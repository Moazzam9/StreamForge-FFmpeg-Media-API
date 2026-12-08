import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import ffmpegStatic from "ffmpeg-static";
import { buildApp } from "../app.js";
import { createJob } from "../db/jobs.js";
import { createMedia, type Media } from "../db/media.js";
import { getJobRuntimeRow } from "../db/job-runtime.js";
import { transcodeSendOptions } from "../queue/queues.js";

// Dedicated queue so the child workers never race the in-process worker
// registered by worker.integration.test.ts (files run in parallel).
process.env.TRANSCODE_QUEUE = "transcode-crash-test";

/**
 * Worker-crash recovery — spawns REAL worker processes (src/worker.ts),
 * SIGKILLs one mid-transcode, and proves pg-boss expire+retry plus the
 * startup sweep get the job finished cleanly.
 *
 * Runs on TRANSCODE_QUEUE=transcode-test (vitest env) so the in-repo dev
 * worker never steals these jobs. Children inherit process.env → same queue.
 */

const execFileAsync = promisify(execFile);
const FFMPEG = ffmpegStatic as unknown as string;
const API_DIR = fileURLToPath(new URL("../..", import.meta.url));

let app: FastifyInstance;
let fixtureDir: string;
let userId = "";
let media: Media;
const children: ChildProcess[] = [];

const workerLogs: string[] = [];

function spawnWorker(): { child: ChildProcess; ready: Promise<void> } {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "src/worker.ts"],
    {
      cwd: API_DIR,
      env: {
        ...process.env,
        // The test app resolved STORAGE_LOCAL_DIR against the vitest cwd
        // (repo root); the child must use the same absolute path or it
        // won't see the uploaded inputs.
        STORAGE_LOCAL_DIR: join(process.cwd(), app.env.STORAGE_LOCAL_DIR),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.push(child);
  const onData = (d: Buffer) => {
    workerLogs.push(d.toString());
    if (workerLogs.join("").length > 200_000) workerLogs.splice(0, 100);
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  let buf = "";
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`worker did not start in 60s. output:\n${buf}`)),
      60_000,
    );
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      if (
        buf.includes("worker process started") ||
        buf.includes("worker registered")
      ) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`worker exited early (code ${code}). output:\n${buf}`));
    });
  });
  // Avoid unhandled rejection if we never await in some path.
  ready.catch(() => {});
  return { child, ready };
}

async function waitForStatus(
  jobId: string,
  pred: (s: string) => boolean,
  timeoutMs: number,
): Promise<string> {
  const start = Date.now();
  let last = "";
  for (;;) {
    const row = await getJobRuntimeRow(app.db, jobId);
    last = row?.status ?? "";
    if (row && pred(row.status)) return row.status;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timeout waiting for job ${jobId} (last: ${last})`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

beforeAll(async () => {
  app = await buildApp();
  fixtureDir = await mkdtemp(join(tmpdir(), "sf-crash-fixtures-"));

  const suffix = Date.now().toString(36);
  const reg = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email: `crash-${suffix}@test.dev`, password: "crash-pass-1" },
  });
  userId = reg.json<{ user: { id: string } }>().user.id;

  // 30s 640x360 clip — long enough that transcode spans the kill + expire window.
  const longPath = join(fixtureDir, "long.mp4");
  await execFileAsync(
    FFMPEG,
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=size=640x360:rate=15",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "30", "-c:v", "libx264", "-preset", "ultrafast",
      "-pix_fmt", "yuv420p", "-c:a", "aac", longPath,
    ],
    { timeout: 120_000 },
  );
  const buf = await readFile(longPath);
  const key = `test-inputs/${randomUUID()}-crash.mp4`;
  await app.storage.putObject(key, buf, "video/mp4");
  media = await createMedia(app.db, userId, {
    storageKey: key,
    filename: "crash.mp4",
    contentType: "video/mp4",
    sizeBytes: buf.length,
  });
}, 180_000);

afterAll(async () => {
  for (const c of children) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* already dead */
    }
  }
  await app.db.query("DELETE FROM users WHERE id = $1", [userId]);
  await rm(fixtureDir, { recursive: true, force: true });
  await app.close();
});

async function runCrashScenario(): Promise<void> {
  const job = await createJob(app.db, userId, media.id, media.storageKey);

  // Short expire so the crashed delivery is redelivered quickly.
  // retryLimit 2 → up to 3 total attempts.
  await app.boss.send(
    app.env.TRANSCODE_QUEUE,
    { jobId: job.id, inputKey: job.inputKey },
    {
      ...transcodeSendOptions(app.env),
      expireInSeconds: 15,
      retryDelay: 2,
      retryLimit: 2,
    },
  );

  // Worker 1: pick up the job and start transcoding.
  const w1 = spawnWorker();
  await w1.ready;
  await waitForStatus(job.id, (s) => s === "transcoding", 90_000);

  // Simulate a hard crash — SIGKILL, no cleanup handlers run.
  w1.child.kill("SIGKILL");
  await new Promise((r) => w1.child.once("exit", r));

  // The 'transcoding' row is now orphaned; the pg-boss job sits 'active'
  // until expireInSeconds (15s) elapses, then retryDelay (2s) → redelivery.
  await new Promise((r) => setTimeout(r, 22_000));

  // Worker 2: picks up the expired/retried delivery and finishes the job.
  const w2 = spawnWorker();
  await w2.ready;
  await waitForStatus(job.id, (s) => s === "completed", 150_000);

  const row = await getJobRuntimeRow(app.db, job.id);
  expect(row!.status).toBe("completed");
  expect(row!.progress).toBe(100);

  // The job was processed more than once (crash attempt + recovery attempt)
  // but completed exactly once — idempotent.
  const { rows: attempts } = await app.db.query<{
    status: string;
  }>(
    "SELECT status FROM job_attempts WHERE job_id = $1 ORDER BY attempt_no",
    [job.id],
  );
  expect(attempts.length).toBeGreaterThanOrEqual(2);
  expect(attempts.filter((a) => a.status === "succeeded")).toHaveLength(1);
  expect(attempts[attempts.length - 1]!.status).toBe("succeeded");

  // Master playlist exists under the deterministic output prefix.
  const master = await app.storage.headObject(
    `${row!.output_prefix}/master.m3u8`,
  );
  expect(master).not.toBeNull();
}

describe("worker crash recovery", () => {
  it(
    "SIGKILL mid-transcode → pg-boss expire+retry → new worker completes the job",
    async () => {
      try {
        await runCrashScenario();
      } catch (err) {
        console.error("--- worker logs ---\n" + workerLogs.join(""));
        throw err;
      }
    },
    300_000,
  );
});
