import { z } from "zod";

/** Lifecycle states of a transcode job. */
export const JobStatusSchema = z.enum([
  "queued",
  "probing",
  "transcoding",
  "packaging",
  "completed",
  "failed",
  "cancelled",
  "dead",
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

export const UserSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  createdAt: z.string().datetime(),
});
export type User = z.infer<typeof UserSchema>;

export const RegisterRequestSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(8).max(128),
});
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

/** Returned by register/login/refresh. Refresh token travels in an httpOnly cookie. */
export const AuthResponseSchema = z.object({
  user: UserSchema,
  accessToken: z.string(),
  accessTokenExpiresIn: z.number().int(),
});
export type AuthResponse = z.infer<typeof AuthResponseSchema>;

export const MediaSchema = z.object({
  id: z.string().uuid(),
  storageKey: z.string(),
  filename: z.string(),
  contentType: z.string().nullable(),
  sizeBytes: z.number().int().min(0),
  durationMs: z.number().int().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  /** SHA-256 hex of the stored bytes; null for externally registered media. */
  checksum: z.string().length(64).nullable(),
  /** ffprobe codec_name of the primary video stream. */
  videoCodec: z.string().nullable(),
  /** ffprobe codec_name of each audio stream. */
  audioCodecs: z.array(z.string()).nullable(),
  bitrateBps: z.number().int().min(0).nullable(),
  /** ffprobe format_name (container), e.g. "mov,mp4,m4a,3gp,3g2,mj2". */
  formatName: z.string().nullable(),
  /** Visitor-media expiry (ISO); null = kept forever. */
  expiresAt: z.string().datetime().nullable(),
  /** Seeded/demo rows cannot be deleted and never expire. */
  protected: z.boolean(),
  createdAt: z.string().datetime(),
});
export type Media = z.infer<typeof MediaSchema>;

export const CreateMediaRequestSchema = z.object({
  storageKey: z.string().min(1).max(1024),
  filename: z.string().min(1).max(512),
  contentType: z.string().max(255).optional(),
  sizeBytes: z.number().int().min(0),
  durationMs: z.number().int().min(0).optional(),
  width: z.number().int().min(1).optional(),
  height: z.number().int().min(1).optional(),
});
export type CreateMediaRequest = z.infer<typeof CreateMediaRequestSchema>;

/** Payload accepted by POST /api/jobs. */
export const CreateJobRequestSchema = z.object({
  mediaId: z.string().uuid(),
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
