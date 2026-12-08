import { describe, expect, it } from "vitest";
import {
  CreateJobRequestSchema,
  JobSchema,
  ProblemDetailsSchema,
} from "./index.js";

const validJob = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  status: "queued",
  inputKey: "inputs/movie.mp4",
  outputPrefix: null,
  progress: null,
  error: null,
  createdAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
};

describe("shared schemas", () => {
  it("JobSchema round-trips a valid job", () => {
    const job = JobSchema.parse(validJob);
    expect(job.status).toBe("queued");
    expect(JobSchema.parse(job)).toEqual(job);
  });

  it("JobSchema rejects invalid status", () => {
    expect(() => JobSchema.parse({ ...validJob, status: "bogus" })).toThrow();
  });

  it("JobSchema rejects out-of-range progress", () => {
    expect(() =>
      JobSchema.parse({ ...validJob, progress: 140 }),
    ).toThrow();
  });

  it("CreateJobRequestSchema requires a media UUID", () => {
    expect(CreateJobRequestSchema.safeParse({ mediaId: "" }).success).toBe(
      false,
    );
    expect(
      CreateJobRequestSchema.safeParse({
        mediaId: "123e4567-e89b-42d3-a456-426614174000",
      }).success,
    ).toBe(true);
  });

  it("ProblemDetailsSchema accepts RFC 7807 shape", () => {
    const p = ProblemDetailsSchema.parse({
      title: "Not Found",
      status: 404,
      detail: "missing",
    });
    expect(p.status).toBe(404);
  });
});
