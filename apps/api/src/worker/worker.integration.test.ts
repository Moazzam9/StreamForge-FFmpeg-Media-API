import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { JobStatus } from "@streamforge/shared";
import ffmpegStatic from "ffmpeg-static";
import { buildApp } from "../app.js";
import { createJob } from "../db/jobs.js";
import { createMedia, type Media } from "../db/media.js";
import {
  getJobRuntimeRow,
  type JobRuntimeRow,
} from "../db/job-runtime.js";
import { transcodeSendOptions } from "../queue/queues.js";
import type { StorageDriver } from "../storage/driver.js";
import { registerWorker } from "./index.js";
import { createLogger } from "../plugins/logger.js";

/**
 * Worker integration tests — real Neon DB, real pg-boss queue
 * (TRANSCODE_QUEUE=transcode-test via vitest env, isolated from any dev
 * worker), real ffmpeg. Fixtures generated with lavfi; nothing committed.
 */

const execFileAsync = promisify(execFile);
const FFMPEG = ffmpegStatic as unknown as string;

let app: FastifyInstance;
let fixtureDir: string;
let token = "";
let userId = "";

const workerEnv = {
  TRANSCODE_CONCURRENCY: 2,
  JOB_RETRY_DELAY_SECONDS: 2,
  JOB_MAX_ATTEMPTS: 3,
};

/** Storage wrapper that can be told to fail the next getStream for a key. */
let failNextGetStreamKey: string | null = null;
let flakyStorage: StorageDriver;

const mediaClip: { current?: Media } = {};
const mediaLong: { current?: Media } = {};
const mediaMissing: { current?: Media } = {};

async function lavfi(out: string, args: string[]): Promise<void> {
  await execFileAsync(
    FFMPEG,
    ["-hide_banner", "-loglevel", "error", "-y", ...args, out],
    { timeout: 120_000 },
  );
}

async function waitForStatus(
  jobId: string,
  pred: (s: JobStatus) => boolean,
  timeoutMs = 60_000,
): Promise<JobRuntimeRow> {
  const start = Date.now();
  let last: JobStatus | undefined;
  for (;;) {
    const row = await getJobRuntimeRow(app.db, jobId);
    last = row?.status;
    if (row && pred(row.status)) return row;
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `timeout waiting for job ${jobId} (last status: ${last ?? "none"})`,
      );
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function waitForAttemptStatus(
  jobId: string,
  pred: (s: string) => boolean,
  timeoutMs = 30_000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    const { rows } = await app.db.query<{ status: string }>(
      "SELECT status FROM job_attempts WHERE job_id = $1 ORDER BY attempt_no DESC LIMIT 1",
      [jobId],
    );
    if (rows[0] && pred(rows[0].status)) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `timeout waiting for attempt on job ${jobId} (last: ${rows[0]?.status ?? "none"})`,
      );
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function attemptRows(jobId: string) {
  const { rows } = await app.db.query<{
    attempt_no: number;
    status: string;
    error: string | null;
  }>(
    "SELECT attempt_no, status, error FROM job_attempts WHERE job_id = $1 ORDER BY attempt_no",
    [jobId],
  );
  return rows;
}

async function enqueue(media: Media) {
  const job = await createJob(app.db, userId, media.id, media.storageKey);
  await app.boss.send(
    app.env.TRANSCODE_QUEUE,
    { jobId: job.id, inputKey: job.inputKey },
    transcodeSendOptions({ ...app.env, ...workerEnv }),
  );
  return job;
}

beforeAll(async () => {
  app = await buildApp();
  fixtureDir = await mkdtemp(join(tmpdir(), "sf-worker-fixtures-"));

  // Test user + token (for cancel/retry endpoint calls).
  const suffix = Date.now().toString(36);
  const reg = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `wk-${suffix}@test.dev`,
      password: "worker-pass-1",
    },
  });
  expect(reg.statusCode).toBe(201);
  const body = reg.json<{ user: { id: string }; accessToken: string }>();
  userId = body.user.id;
  token = body.accessToken;

  // Fixtures: 4s small clip + 30s larger clip (cancel/crash window).
  const clipPath = join(fixtureDir, "clip.mp4");
  const longPath = join(fixtureDir, "long.mp4");
  await lavfi(clipPath, [
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-t", "4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
  ]);
  await lavfi(longPath, [
    "-f", "lavfi", "-i", "testsrc=size=640x360:rate=15",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-t", "30", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
  ]);

  const clipBuf = await readFile(clipPath);
  const longBuf = await readFile(longPath);
  const clipKey = `test-inputs/${randomUUID()}-clip.mp4`;
  const longKey = `test-inputs/${randomUUID()}-long.mp4`;
  await app.storage.putObject(clipKey, clipBuf, "video/mp4");
  await app.storage.putObject(longKey, longBuf, "video/mp4");

  mediaClip.current = await createMedia(app.db, userId, {
    storageKey: clipKey,
    filename: "clip.mp4",
    contentType: "video/mp4",
    sizeBytes: clipBuf.length,
  });
  mediaLong.current = await createMedia(app.db, userId, {
    storageKey: longKey,
    filename: "long.mp4",
    contentType: "video/mp4",
    sizeBytes: longBuf.length,
  });
  // Media row whose storage object does not exist → permanent failure.
  mediaMissing.current = await createMedia(app.db, userId, {
    storageKey: `test-inputs/${randomUUID()}-missing.mp4`,
    filename: "missing.mp4",
    contentType: "video/mp4",
    sizeBytes: 1234,
  });

  // Worker under test: concurrency 2, fast retry delay, flaky-injectable storage.
  flakyStorage = new Proxy(app.storage, {
    get(target, prop) {
      if (prop === "getStream") {
        return async (key: string) => {
          if (failNextGetStreamKey === key) {
            failNextGetStreamKey = null;
            throw new Error("simulated transient storage failure");
          }
          return target.getStream(key);
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });

  const testEnv = { ...app.env, ...workerEnv };
  await registerWorker({
    pool: app.db,
    boss: app.boss,
    storage: flakyStorage,
    env: testEnv,
    logger: createLogger(testEnv),
  });
});

afterAll(async () => {
  await app.db.query("DELETE FROM users WHERE id = $1", [userId]);
  await rm(fixtureDir, { recursive: true, force: true });
  await app.close();
});

describe("worker lifecycle", () => {
  it("success: transcodes a real clip → completed with renditions + master playlist", async () => {
    const job = await enqueue(mediaClip.current!);
    const done = await waitForStatus(job.id, (s) => s === "completed", 90_000);
    expect(done.progress).toBe(100);
    expect(done.output_prefix).toMatch(/^outputs\//);
    // completeJob lands before finishAttempt — wait for the attempt row.
    await waitForAttemptStatus(job.id, (s) => s === "succeeded", 15_000);

    const { rows: rends } = await app.db.query<{
      variant: string;
      playlist_key: string;
      width: number;
      height: number;
      codecs: string | null;
    }>("SELECT variant, playlist_key, width, height, codecs FROM renditions WHERE job_id = $1", [job.id]);
    expect(rends.length).toBeGreaterThanOrEqual(1);
    expect(rends[0]!.playlist_key).toContain("/index.m3u8");

    const masterKey = `${done.output_prefix}/master.m3u8`;
    const master = (await app.storage.getObject(masterKey)).toString();
    expect(master).toContain("#EXT-X-STREAM-INF");
    expect(master).toContain("RESOLUTION=");

    const attempts = await attemptRows(job.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.status).toBe("succeeded");
  }, 120_000);

  it("transient failure → status 'failed' → pg-boss retry → completed", async () => {
    const media = mediaClip.current!;
    failNextGetStreamKey = media.storageKey;
    const job = await enqueue(media);

    // First attempt fails on getStream → 'failed' (retry pending).
    await waitForStatus(job.id, (s) => s === "failed", 30_000);
    // Backoff retry picks it up and completes.
    const done = await waitForStatus(job.id, (s) => s === "completed", 90_000);
    expect(done.status).toBe("completed");
    await waitForAttemptStatus(job.id, (s) => s === "succeeded", 15_000);

    const attempts = await attemptRows(job.id);
    expect(attempts.map((a) => a.status)).toEqual(["failed", "succeeded"]);
    expect(attempts[0]!.error).toContain("simulated transient storage failure");
  }, 120_000);

  it("permanent failure (missing input) → 'dead' on first attempt, no retry", async () => {
    const job = await enqueue(mediaMissing.current!);
    const dead = await waitForStatus(job.id, (s) => s === "dead", 30_000);
    expect(dead.error).toContain("input object not found");
    // Job row flips to 'dead' just before the attempt row closes — wait for it.
    await waitForAttemptStatus(job.id, (s) => s === "failed", 15_000);

    const attempts = await attemptRows(job.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.status).toBe("failed");
    expect(attempts[0]!.error).toContain("input object not found");

    // Give pg-boss a moment — it must NOT redeliver a dead job.
    await new Promise((r) => setTimeout(r, 3_000));
    expect(await attemptRows(job.id)).toHaveLength(1);
  }, 60_000);

  it("cancel mid-transcode kills ffmpeg → status 'cancelled', attempt 'cancelled'", async () => {
    const job = await enqueue(mediaLong.current!);
    // Wait until ffmpeg is actually running.
    await waitForStatus(job.id, (s) => s === "transcoding", 60_000);

    const res = await app.inject({
      method: "POST",
      url: `/api/jobs/${job.id}/cancel`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ status: string }>().status).toBe("cancelled");

    // The cancel watcher aborts ffmpeg; attempt closes as 'cancelled'.
    await waitForAttemptStatus(job.id, (s) => s === "cancelled", 30_000);

    // Status must stay 'cancelled' — worker must not overwrite it.
    await new Promise((r) => setTimeout(r, 2_000));
    const row = await getJobRuntimeRow(app.db, job.id);
    expect(row!.status).toBe("cancelled");
  }, 120_000);

  it("manual retry re-enqueues a dead job", async () => {
    const job = await enqueue(mediaMissing.current!);
    await waitForStatus(job.id, (s) => s === "dead", 30_000);

    const res = await app.inject({
      method: "POST",
      url: `/api/jobs/${job.id}/retry`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ status: string }>().status).toBe("queued");

    // Worker picks it up again → fails permanently → dead, attempt_no 2.
    await waitForStatus(job.id, (s) => s === "dead", 60_000);
    const attempts = await attemptRows(job.id);
    expect(attempts.map((a) => a.attempt_no)).toEqual([1, 2]);
  }, 90_000);

  it("no duplicate processing: 3 concurrent jobs → exactly 1 succeeded attempt each", async () => {
    const jobs = await Promise.all([
      enqueue(mediaClip.current!),
      enqueue(mediaClip.current!),
      enqueue(mediaClip.current!),
    ]);
    for (const j of jobs) {
      await waitForStatus(j.id, (s) => s === "completed", 90_000);
      await waitForAttemptStatus(j.id, (s) => s === "succeeded", 15_000);
    }
    for (const j of jobs) {
      const attempts = await attemptRows(j.id);
      const succeeded = attempts.filter((a) => a.status === "succeeded");
      expect(succeeded).toHaveLength(1);
      expect(attempts.every((a) => a.status !== "running")).toBe(true);
    }
  }, 150_000);
});
