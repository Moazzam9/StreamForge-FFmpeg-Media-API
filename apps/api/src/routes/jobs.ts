import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CreateJobRequestSchema,
  JobSchema,
  type Job,
} from "@streamforge/shared";
import { createJob, getJob, listJobs } from "../db/jobs.js";
import { countActiveJobs, getMedia } from "../db/media.js";
import { toJsonSchema } from "../lib/json-schema.js";
import { QUEUE_TRANSCODE } from "../queue/queues.js";
import { HttpError } from "../plugins/errors.js";

const JobIdParamsSchema = z.object({ id: z.string().uuid() });
const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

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
          401: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request) => {
      const { limit } = ListQuerySchema.parse(request.query);
      return listJobs(app.db, request.user!.id, limit);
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
          400: { type: "object", additionalProperties: true },
          401: { type: "object", additionalProperties: true },
          404: { type: "object", additionalProperties: true },
          429: { type: "object", additionalProperties: true },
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
      await app.boss.send(QUEUE_TRANSCODE, {
        jobId: job.id,
        inputKey: job.inputKey,
      });
      request.log.info(
        { jobId: job.id, inputKey: job.inputKey, userId },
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
          401: { type: "object", additionalProperties: true },
          404: { type: "object", additionalProperties: true },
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
}
