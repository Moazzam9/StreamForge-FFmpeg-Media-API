import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CreateJobRequestSchema,
  JobSchema,
  JobStatusSchema,
  type Job,
} from "@streamforge/shared";
import {
  cancelJob,
  createJob,
  getJob,
  listJobs,
  resetJobForRetry,
} from "../db/jobs.js";
import {
  countActiveJobs,
  countActiveJobsGlobal,
  getMedia,
} from "../db/media.js";
import { toJsonSchema } from "../lib/json-schema.js";
import { sendTranscodeJob } from "../queue/queues.js";
import { HttpError } from "../plugins/errors.js";
import { canCancel, canRetry } from "../jobs/statemachine.js";

const JobIdParamsSchema = z.object({ id: z.string().uuid() });
const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: JobStatusSchema.optional(),
});

const PROBLEM = { type: "object", additionalProperties: true } as const;

export async function jobRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/api/jobs",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["jobs"],
        summary: "List the current user's transcode jobs (newest first)",
        security: [{ bearerAuth: [] }],
        querystring: toJsonSchema(ListQuerySchema),
        response: {
          200: { type: "array", items: toJsonSchema(JobSchema) },
          401: PROBLEM,
        },
      },
    },
    async (request) => {
      const { limit, status } = ListQuerySchema.parse(request.query);
      return listJobs(app.db, request.user!.id, limit, status);
    },
  );

  app.post(
    "/api/jobs",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["jobs"],
        summary: "Enqueue a transcode job for one of your media objects",
        security: [{ bearerAuth: [] }],
        body: toJsonSchema(CreateJobRequestSchema),
        response: {
          201: toJsonSchema(JobSchema),
          400: PROBLEM,
          401: PROBLEM,
          404: PROBLEM,
          429: PROBLEM,
        },
      },
    },
    async (request, reply) => {
      const userId = request.user!.id;
      const body = CreateJobRequestSchema.parse(request.body);

      // Ownership: media must belong to this user.
      const media = await getMedia(app.db, userId, body.mediaId);
      if (!media) {
        throw new HttpError(404, "Not Found", `media not found: ${body.mediaId}`);
      }

      // Quota: cap concurrent active jobs per user.
      const active = await countActiveJobs(app.db, userId);
      if (active >= app.env.QUOTA_MAX_ACTIVE_JOBS_PER_USER) {
        throw new HttpError(
          429,
          "Too Many Requests",
          `active job quota reached (${app.env.QUOTA_MAX_ACTIVE_JOBS_PER_USER})`,
        );
      }

      // Global cap: the host has finite CPU — refuse rather than queue forever.
      if (app.env.MAX_CONCURRENT_JOBS > 0) {
        const globalActive = await countActiveJobsGlobal(app.db);
        if (globalActive >= app.env.MAX_CONCURRENT_JOBS) {
          throw new HttpError(
            429,
            "Too Many Requests",
            "the server is busy processing other jobs — try again shortly",
          );
        }
      }

      // The stored object must actually exist.
      const size = await app.storage.headObject(media.storageKey);
      if (size === null) {
        throw new HttpError(
          404,
          "Not Found",
          `stored object missing: ${media.storageKey}`,
        );
      }

      const job: Job = await createJob(app.db, userId, media.id, media.storageKey);
      const queueJobId = await sendTranscodeJob(app.boss, app.env, {
        jobId: job.id,
        inputKey: job.inputKey,
      });
      request.log.info(
        {
          jobId: job.id,
          queueJobId,
          queue: app.env.TRANSCODE_QUEUE,
          inputKey: job.inputKey,
          userId,
        },
        "job enqueued",
      );

      return reply.status(201).send(job);
    },
  );

  app.get(
    "/api/jobs/:id",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["jobs"],
        summary: "Get one of your jobs by ID",
        security: [{ bearerAuth: [] }],
        params: toJsonSchema(JobIdParamsSchema),
        response: {
          200: toJsonSchema(JobSchema),
          401: PROBLEM,
          404: PROBLEM,
        },
      },
    },
    async (request) => {
      const { id } = JobIdParamsSchema.parse(request.params);
      const job = await getJob(app.db, request.user!.id, id);
      if (!job) {
        throw new HttpError(404, "Not Found", `job not found: ${id}`);
      }
      return job;
    },
  );

  app.post(
    "/api/jobs/:id/cancel",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["jobs"],
        summary: "Cancel one of your jobs (kills ffmpeg if running)",
        security: [{ bearerAuth: [] }],
        params: toJsonSchema(JobIdParamsSchema),
        response: {
          200: toJsonSchema(JobSchema),
          401: PROBLEM,
          404: PROBLEM,
          409: PROBLEM,
        },
      },
    },
    async (request) => {
      const { id } = JobIdParamsSchema.parse(request.params);
      const userId = request.user!.id;
      const existing = await getJob(app.db, userId, id);
      if (!existing) {
        throw new HttpError(404, "Not Found", `job not found: ${id}`);
      }
      if (!canCancel(existing.status)) {
        throw new HttpError(
          409,
          "Conflict",
          `job cannot be cancelled from status '${existing.status}'`,
        );
      }
      const job = await cancelJob(app.db, userId, id);
      if (!job) {
        // Status changed between the read and the update.
        throw new HttpError(409, "Conflict", "job is no longer cancellable");
      }
      request.log.info({ jobId: id }, "job cancelled");
      return job;
    },
  );

  app.post(
    "/api/jobs/:id/retry",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["jobs"],
        summary: "Re-queue a failed, dead, or cancelled job",
        security: [{ bearerAuth: [] }],
        params: toJsonSchema(JobIdParamsSchema),
        response: {
          200: toJsonSchema(JobSchema),
          401: PROBLEM,
          404: PROBLEM,
          409: PROBLEM,
        },
      },
    },
    async (request) => {
      const { id } = JobIdParamsSchema.parse(request.params);
      const userId = request.user!.id;
      const existing = await getJob(app.db, userId, id);
      if (!existing) {
        throw new HttpError(404, "Not Found", `job not found: ${id}`);
      }
      if (!canRetry(existing.status)) {
        throw new HttpError(
          409,
          "Conflict",
          `job cannot be retried from status '${existing.status}'`,
        );
      }
      const job = await resetJobForRetry(app.db, userId, id);
      if (!job) {
        throw new HttpError(409, "Conflict", "job is no longer retryable");
      }
      const queueJobId = await sendTranscodeJob(app.boss, app.env, {
        jobId: job.id,
        inputKey: job.inputKey,
      });
      request.log.info(
        {
          jobId: id,
          queueJobId,
          queue: app.env.TRANSCODE_QUEUE,
        },
        "job re-enqueued for retry",
      );
      return job;
    },
  );
}
