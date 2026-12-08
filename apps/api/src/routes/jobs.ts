import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CreateJobRequestSchema,
  JobSchema,
  type Job,
} from "@streamforge/shared";
import { createJob, getJob, listJobs } from "../db/jobs.js";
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
      schema: {
        tags: ["jobs"],
        summary: "List transcode jobs (newest first)",
        querystring: toJsonSchema(ListQuerySchema),
        response: {
          200: {
            type: "array",
            items: toJsonSchema(JobSchema),
          },
        },
      },
    },
    async (request) => {
      const { limit } = ListQuerySchema.parse(request.query);
      return listJobs(app.db, limit);
    },
  );

  app.post(
    "/api/jobs",
    {
      schema: {
        tags: ["jobs"],
        summary: "Enqueue a transcode job for an uploaded source object",
        body: toJsonSchema(CreateJobRequestSchema),
        response: {
          201: toJsonSchema(JobSchema),
          400: { type: "object", additionalProperties: true },
          404: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const body = CreateJobRequestSchema.parse(request.body);

      // The source object must already exist in storage.
      const size = await app.storage.headObject(body.inputKey);
      if (size === null) {
        throw new HttpError(
          404,
          "Not Found",
          `input object not found: ${body.inputKey}`,
        );
      }

      const job: Job = await createJob(app.db, body.inputKey);
      await app.boss.send(QUEUE_TRANSCODE, {
        jobId: job.id,
        inputKey: job.inputKey,
      });
      request.log.info({ jobId: job.id, inputKey: job.inputKey }, "job enqueued");

      return reply.status(201).send(job);
    },
  );

  app.get(
    "/api/jobs/:id",
    {
      schema: {
        tags: ["jobs"],
        summary: "Get a job by ID",
        params: toJsonSchema(JobIdParamsSchema),
        response: {
          200: toJsonSchema(JobSchema),
          404: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request) => {
      const { id } = JobIdParamsSchema.parse(request.params);
      const job = await getJob(app.db, id);
      if (!job) {
        throw new HttpError(404, "Not Found", `job not found: ${id}`);
      }
      return job;
    },
  );
}
