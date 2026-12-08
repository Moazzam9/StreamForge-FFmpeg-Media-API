import { z } from "zod";

/** Lifecycle states of a transcode job. */
export const JobStatusSchema = z.enum([
  "queued",
  "processing",
  "completed",
  "failed",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

/** A media processing job as exposed by the API. */
export const JobSchema = z.object({
  id: z.string().uuid(),
  status: JobStatusSchema,
  /** Storage key / path of the uploaded source object. */
  inputKey: z.string(),
  /** Storage key prefix where HLS output is written. */
  outputPrefix: z.string().nullable(),
  /** 0-100, null until processing starts. */
  progress: z.number().min(0).max(100).nullable(),
  error: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Job = z.infer<typeof JobSchema>;

/** Payload accepted by POST /api/jobs. */
export const CreateJobRequestSchema = z.object({
  inputKey: z.string().min(1).max(1024),
});
export type CreateJobRequest = z.infer<typeof CreateJobRequestSchema>;

export const HealthResponseSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  uptimeSeconds: z.number(),
  version: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** RFC 7807 problem details. */
export const ProblemDetailsSchema = z.object({
  type: z.string().url().optional(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
  instance: z.string().optional(),
});
export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;

/** Job statuses emitted over SSE on /api/jobs/:id/events. */
export const JobEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    jobId: z.string().uuid(),
    progress: z.number().min(0).max(100),
  }),
  z.object({
    type: z.literal("status"),
    jobId: z.string().uuid(),
    status: JobStatusSchema,
  }),
  z.object({
    type: z.literal("error"),
    jobId: z.string().uuid(),
    message: z.string(),
  }),
]);
export type JobEvent = z.infer<typeof JobEventSchema>;
