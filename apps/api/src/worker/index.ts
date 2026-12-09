import { createWriteStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import type PgBoss from "pg-boss";
import type { Env } from "../config/env.js";
import type { Logger } from "../plugins/logger.js";
import type { StorageDriver } from "../storage/driver.js";
import { StorageNotFoundError, InvalidStorageKeyError } from "../storage/driver.js";
import { HttpError } from "../plugins/errors.js";
import { probeAndValidate } from "../media/probe.js";
import { resolveFfmpegPaths } from "../ffmpeg/paths.js";
import { transcodeAndUpload } from "../transcode/engine.js";
import {
  sendTranscodeJob,
  type TranscodeJobData,
} from "../queue/queues.js";
import {
  completeJob,
  finishAttempt,
  getJobRuntimeRow,
  listCancelledAmong,
  listQueuedJobsMissingDelivery,
  recordJobFailure,
  recoverStaleJobs,
  saveRenditions,
  setJobPhase,
  startAttempt,
  sweepStaleAttempts,
  type JobRuntimeRow,
} from "../db/job-runtime.js";
import {
  failureDisposition,
  isTerminal,
  type FailureDisposition,
} from "../jobs/statemachine.js";

const WORKER_ID = `${hostname()}:${process.pid}`;
const CANCEL_POLL_MS = 2_000;
/** How often to sweep 'queued' jobs that have no live pg-boss delivery. */
const ORPHAN_QUEUE_SWEEP_MS = 30_000;
/** Grace period before a 'queued' job with no delivery is considered orphaned. */
const QUEUED_ORPHAN_GRACE_MS = 60_000;
const PROGRESS_MIN_INTERVAL_MS = 1_000;
/** Temp dirs (sf-job-*, sf-transcode-*, streamforge-*) older than this are swept. */
const TEMP_SWEEP_PREFIXES = ["sf-job-", "sf-transcode-", "streamforge-"];

export interface WorkerDeps {
  pool: pg.Pool;
  boss: PgBoss;
  storage: StorageDriver;
  env: Env;
  logger: Logger;
}

/** Abort raised when the job row flips to 'cancelled' mid-run. */
class JobCancelledError extends Error {
  constructor() {
    super("job cancelled");
    this.name = "JobCancelledError";
  }
}

/** Validation/not-found failures can never succeed on retry → dead-letter. */
class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
  }
}

function isPermanentError(err: unknown): boolean {
  if (err instanceof PermanentJobError) return true;
  if (err instanceof JobCancelledError) return false;
  if (err instanceof StorageNotFoundError) return true;
  if (err instanceof InvalidStorageKeyError) return true;
  if (err instanceof HttpError && err.statusCode >= 400 && err.statusCode < 500) {
    return true;
  }
  return false;
}

interface HandleOutcome {
  retry: boolean;
}

async function handleJobFailure(
  deps: WorkerDeps,
  job: JobRuntimeRow,
  attempt: { id: string; attemptNo: number },
  err: unknown,
  log: Logger,
): Promise<HandleOutcome> {
  const { pool, env } = deps;
  const message = err instanceof Error ? err.message : String(err);

  // Re-read: a cancel may have landed while ffmpeg was being killed.
  const current = await getJobRuntimeRow(pool, job.id).catch(() => null);
  const currentStatus = current?.status ?? job.status;
  const cancelled =
    err instanceof JobCancelledError || currentStatus === "cancelled";

  const disposition: FailureDisposition = cancelled
    ? "cancelled"
    : failureDisposition({
        currentStatus,
        attemptNo: attempt.attemptNo,
        maxAttempts: env.JOB_MAX_ATTEMPTS,
        permanent: isPermanentError(err),
      });

  if (disposition === "cancelled") {
    await finishAttempt(pool, attempt.id, "cancelled", message);
    log.info({ attemptNo: attempt.attemptNo }, "job cancelled");
    return { retry: false };
  }
  if (disposition === "dead") {
    await recordJobFailure(pool, job.id, "dead", message);
    await finishAttempt(pool, attempt.id, "failed", message);
    log.error(
      { attemptNo: attempt.attemptNo, err },
      "job dead-lettered (permanent or attempts exhausted)",
    );
    return { retry: false };
  }

  await recordJobFailure(pool, job.id, "failed", message);
  await finishAttempt(pool, attempt.id, "failed", message);
  log.warn(
    { attemptNo: attempt.attemptNo, err },
    "job attempt failed — pg-boss will retry with backoff",
  );
  return { retry: true };
}

async function handleTranscodeJob(
  deps: WorkerDeps,
  data: TranscodeJobData | undefined,
): Promise<void> {
  if (!data?.jobId) return;
  const { pool, storage, env, logger } = deps;
  const log = logger.child({
    jobId: data.jobId,
    queue: deps.env.TRANSCODE_QUEUE,
  });

  const job = await getJobRuntimeRow(pool, data.jobId);
  if (!job) {
    log.warn("job row not found; skipping");
    return;
  }
  // Idempotency: never touch terminal/cancelled jobs (covers boss redelivery).
  if (isTerminal(job.status) || job.status === "cancelled") return;

  // Single-flight: a Postgres advisory lock keyed on the job id guarantees
  // only one handler runs ffmpeg for this job, even across worker processes
  // or an expire/redelivery overlap after a crash.
  //
  // The lock MUST live on a dedicated DIRECT (non-pooled) connection: it is
  // session-scoped, and a pooled/pgbouncer session can outlive a killed
  // client — leaving a ghost lock behind (observed on Neon).
  const lockClient = new pg.Client({
    connectionString: env.DATABASE_URL_DIRECT,
  });
  try {
    await lockClient.connect();
  } catch (err) {
    await lockClient.end().catch(() => {});
    throw err;
  }
  let locked = false;
  try {
    const { rows } = await lockClient.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
      [`job:${job.id}`],
    );
    locked = rows[0]!.ok;
    if (!locked) {
      // Another delivery/worker owns this job right now. THROW (not return):
      // returning would let pg-boss mark the delivery complete while the
      // job is still being processed — a crash of the lock holder would
      // then leave the row stuck with no delivery left to recover it.
      log.info("job locked by another worker; will retry later");
      throw new Error(`job ${job.id} is locked by another worker`);
    }

    const controller = new AbortController();
    activeCancels.set(job.id, controller);
    try {
      // Fresh status read under the lock — a cancel may have landed between
      // the first read and lock acquisition.
      const fresh = await getJobRuntimeRow(pool, job.id);
      if (!fresh || isTerminal(fresh.status) || fresh.status === "cancelled") {
        return;
      }

      const attempt = await startAttempt(pool, job.id, WORKER_ID);
      let workDir: string | null = null;
      try {
        // ── Phase: probing ────────────────────────────────────────────
        await setJobPhase(pool, job.id, "probing", { progress: 5 });
        const size = await storage.headObject(job.input_key);
        if (size === null) {
          throw new PermanentJobError(`input object not found: ${job.input_key}`);
        }
        workDir = await mkdtemp(join(tmpdir(), "sf-job-"));
        const inputPath = join(workDir, "input");
        const src = await storage.getStream(job.input_key);
        await pipeline(Readable.from(src), createWriteStream(inputPath));

        // ffprobe validation: container + codec + duration (422 → permanent).
        const probe = await probeAndValidate(env, inputPath);
        log.info(
          {
            inputKey: job.input_key,
            bytes: size,
            format: probe.formatName,
            durationMs: probe.durationMs,
            videoCodec: probe.videoCodec,
          },
          "media probed",
        );

        // ── Phase: transcoding ────────────────────────────────────────
        await setJobPhase(pool, job.id, "transcoding", { progress: 15 });
        const { ffmpegPath, ffprobePath } = resolveFfmpegPaths(env);
        let lastPct = -1;
        let lastWrite = 0;
        const onProgress = (pct: number) => {
          const jobPct = 15 + Math.round(pct * 0.8); // map 0-100 → 15-95
          const now = Date.now();
          if (
            jobPct !== lastPct &&
            (now - lastWrite >= PROGRESS_MIN_INTERVAL_MS || jobPct >= 95)
          ) {
            lastPct = jobPct;
            lastWrite = now;
            void setJobPhase(
              pool,
              job.id,
              "transcoding",
              { progress: jobPct },
              "progress",
            ).catch(() => {});
          }
        };

        const result = await transcodeAndUpload({
          ffmpegPath,
          ffprobePath,
          inputPath,
          outputPrefix: job.output_prefix ?? `outputs/${job.id}`,
          storage,
          sourceProbe: probe,
          timeoutMs: env.JOB_TIMEOUT_MS,
          signal: controller.signal,
          onProgress,
        });

        // ── Phase: packaging ─────────────────────────────────────────
        const prePack = await getJobRuntimeRow(pool, job.id);
        if (prePack?.status === "cancelled") throw new JobCancelledError();
        await setJobPhase(pool, job.id, "packaging", { progress: 96 });
        const codecs = [probe.videoCodec, ...probe.audioCodecs]
          .filter(Boolean)
          .join("/");
        await saveRenditions(
          pool,
          job.id,
          job.media_id,
          result.renditions,
          codecs || null,
        );
        await completeJob(pool, job.id);
        await finishAttempt(pool, attempt.id, "succeeded");
        log.info(
          {
            renditions: result.renditions.length,
            elapsedMs: result.elapsedMs,
            masterKey: result.masterKey,
          },
          "job completed",
        );
      } catch (err) {
        const outcome = await handleJobFailure(deps, job, attempt, err, log);
        if (outcome.retry) throw err; // pg-boss applies backoff + retryLimit
      } finally {
        if (workDir) await rm(workDir, { recursive: true, force: true });
      }
    } finally {
      activeCancels.delete(job.id);
    }
  } finally {
    if (locked) {
      await lockClient
        .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
          `job:${job.id}`,
        ])
        .catch(() => {});
    }
    await lockClient.end().catch(() => {});
  }
}

/** module-level registry of in-flight jobs → their cancel controller. */
const activeCancels = new Map<string, AbortController>();

async function pollCancelledJobs(
  deps: WorkerDeps,
  timer: NodeJS.Timeout,
): Promise<void> {
  const { pool } = deps;
  // Self-terminate once the pool is closed (app shutdown / test teardown).
  if ((pool as pg.Pool & { ended?: boolean }).ended) {
    clearInterval(timer);
    return;
  }
  const ids = [...activeCancels.keys()];
  if (ids.length === 0) return;
  try {
    const cancelled = await listCancelledAmong(pool, ids);
    for (const id of cancelled) activeCancels.get(id)?.abort();
  } catch {
    // transient DB error — next tick retries
  }
}

/**
 * Re-enqueue 'queued' jobs whose pg-boss delivery is gone — boss.send()
 * returned null, or the delivery expired with retries exhausted. Without
 * this they sit in 'queued' forever, still counting against the global
 * concurrency cap and blocking every new job with 429.
 */
async function recoverQueuedOrphans(deps: WorkerDeps): Promise<number> {
  const { pool, boss, env, logger } = deps;
  if ((pool as pg.Pool & { ended?: boolean }).ended) return 0;
  const orphans = await listQueuedJobsMissingDelivery(
    pool,
    env.TRANSCODE_QUEUE,
    QUEUED_ORPHAN_GRACE_MS,
  );
  for (const o of orphans) {
    await sendTranscodeJob(boss, env, { jobId: o.id, inputKey: o.input_key });
  }
  if (orphans.length > 0) {
    logger.warn(
      { requeued: orphans.length, jobIds: orphans.map((o) => o.id) },
      "re-enqueued queued jobs with no pg-boss delivery",
    );
  }
  return orphans.length;
}

/** Remove orphaned temp dirs left by crashed workers / killed ffmpeg. */
export async function sweepTempDirs(maxAgeMs: number): Promise<number> {
  const dir = tmpdir();
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const entry of await readdir(dir).catch(() => [] as string[])) {
    if (!TEMP_SWEEP_PREFIXES.some((p) => entry.startsWith(p))) continue;
    const full = join(dir, entry);
    const s = await stat(full).catch(() => null);
    if (s?.isDirectory() && s.mtimeMs < cutoff) {
      await rm(full, { recursive: true, force: true }).catch(() => {});
      removed += 1;
    }
  }
  return removed;
}

/**
 * Startup crash recovery:
 * 1. attempts stuck 'running' past the timeout → marked failed ('worker lost')
 * 2. jobs stuck in probing/transcoding/packaging past the timeout → 'queued'
 *    and re-enqueued (their pg-boss delivery may already be gone)
 */
export async function recoverOrphanedJobs(deps: WorkerDeps): Promise<{
  staleAttempts: number;
  requeuedJobs: number;
}> {
  const { pool, boss, env, logger } = deps;
  const staleMs = env.JOB_TIMEOUT_MS + 60_000;

  const staleAttempts = await sweepStaleAttempts(pool, staleMs);
  if (staleAttempts > 0) {
    logger.warn({ staleAttempts }, "swept stale running attempts");
  }

  // recoverStaleJobs returns ids; fetch their input keys for re-enqueue.
  const staleIds = await recoverStaleJobs(pool, staleMs);
  let requeued = 0;
  for (const id of staleIds) {
    const row = await getJobRuntimeRow(pool, id);
    if (row && row.status === "queued") {
      await sendTranscodeJob(boss, env, {
        jobId: row.id,
        inputKey: row.input_key,
      });
      requeued += 1;
    }
  }
  if (requeued > 0) {
    logger.warn({ requeued }, "re-enqueued jobs orphaned by a worker crash");
  }

  const sweptTemps = await sweepTempDirs(env.JOB_TIMEOUT_MS + 5 * 60_000);
  if (sweptTemps > 0) {
    logger.info({ sweptTemps }, "swept orphaned temp dirs");
  }

  return { staleAttempts, requeuedJobs: requeued };
}

export async function registerWorker(deps: WorkerDeps): Promise<void> {
  const { boss, env, logger } = deps;

  // Verify this worker is polling the same pgboss schema/DB the API sends
  // to — a missing queue row here means sends silently no-op.
  try {
    const { rows } = await deps.pool.query<{ name: string }>(
      "SELECT name FROM pgboss.queue WHERE name = $1",
      [env.TRANSCODE_QUEUE],
    );
    logger.info(
      {
        queue: env.TRANSCODE_QUEUE,
        queueRowFound: rows.length > 0,
        database: env.DATABASE_URL_DIRECT.replace(/:[^:@/]+@/, ":***@").replace(/^.*@/, ""),
      },
      "pgboss queue state verified",
    );
  } catch (err) {
    logger.warn({ err, queue: env.TRANSCODE_QUEUE }, "pgboss queue probe failed");
  }

  // Crash recovery before taking new work.
  await recoverOrphanedJobs(deps).catch((err) => {
    logger.error({ err }, "startup recovery failed");
  });
  await recoverQueuedOrphans(deps).catch((err) => {
    logger.error({ err }, "queued-orphan recovery failed");
  });

  const handler = async (jobs: PgBoss.Job<TranscodeJobData>[]) => {
    logger.info(
      {
        queue: env.TRANSCODE_QUEUE,
        delivered: jobs.length,
        jobIds: jobs.map((j) => j.data?.jobId).filter(Boolean),
      },
      "pg-boss delivered jobs to worker",
    );
    for (const j of jobs) {
      await handleTranscodeJob(deps, j.data);
    }
  };

  // pg-boss v10 has no localConcurrency option — each work() call is an
  // independent fetcher, so N registrations = N concurrent jobs.
  for (let i = 0; i < env.TRANSCODE_CONCURRENCY; i += 1) {
    await boss.work<TranscodeJobData>(
      env.TRANSCODE_QUEUE,
      { batchSize: 1 },
      handler,
    );
  }

  const timer = setInterval(() => {
    void pollCancelledJobs(deps, timer);
  }, CANCEL_POLL_MS);
  timer.unref?.();

  const orphanTimer = setInterval(() => {
    void recoverQueuedOrphans(deps).catch((err) => {
      logger.warn({ err }, "queued-orphan sweep failed");
    });
  }, ORPHAN_QUEUE_SWEEP_MS);
  orphanTimer.unref?.();

  logger.info(
    {
      queue: env.TRANSCODE_QUEUE,
      concurrency: env.TRANSCODE_CONCURRENCY,
    },
    "worker registered",
  );
}
