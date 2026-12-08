import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type pg from "pg";
import type PgBoss from "pg-boss";
import type { Env } from "../config/env.js";
import type { Logger } from "../plugins/logger.js";
import type { StorageDriver } from "../storage/driver.js";
import { resolveFfmpegPaths } from "../ffmpeg/paths.js";
import { QUEUE_TRANSCODE, type TranscodeJobData } from "../queue/queues.js";

const execFileAsync = promisify(execFile);

interface JobRow {
  id: string;
  status: string;
  input_key: string;
}

export interface WorkerDeps {
  pool: pg.Pool;
  boss: PgBoss;
  storage: StorageDriver;
  env: Env;
  logger: Logger;
}

async function setJobStatus(
  pool: pg.Pool,
  jobId: string,
  status: "processing" | "completed" | "failed",
  fields: { progress?: number | null; error?: string | null } = {},
): Promise<void> {
  await pool.query(
    `UPDATE jobs
       SET status = $2,
           progress = COALESCE($3, progress),
           error = COALESCE($4, error)
     WHERE id = $1`,
    [jobId, status, fields.progress ?? null, fields.error ?? null],
  );
}

/** Probe a media file with ffprobe (argument array — never a shell string). */
async function probeMedia(ffprobePath: string, file: string): Promise<unknown> {
  const { stdout } = await execFileAsync(
    ffprobePath,
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      file,
    ],
    { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
}

async function handleTranscodeJob(
  deps: WorkerDeps,
  data: TranscodeJobData,
): Promise<void> {
  const { pool, storage, env, logger } = deps;
  const log = logger.child({ jobId: data.jobId, queue: QUEUE_TRANSCODE });

  const { rows } = await pool.query<JobRow>(
    "SELECT id, status, input_key FROM jobs WHERE id = $1",
    [data.jobId],
  );
  const job = rows[0];
  if (!job) {
    log.warn("job row not found; skipping");
    return;
  }

  const workDir = await mkdtemp(join(tmpdir(), "streamforge-"));
  const inputPath = join(workDir, "input");
  try {
    // Real check: the source object must exist in storage.
    const size = await storage.headObject(job.input_key);
    if (size === null) {
      await setJobStatus(pool, job.id, "failed", {
        error: `input object not found: ${job.input_key}`,
      });
      log.warn({ inputKey: job.input_key }, "input object missing");
      return;
    }

    await setJobStatus(pool, job.id, "processing", { progress: 10 });

    const body = await storage.getObject(job.input_key);
    await writeFile(inputPath, body);
    await setJobStatus(pool, job.id, "processing", { progress: 40 });

    // Real ffprobe validation of the media container.
    const { ffprobePath } = resolveFfmpegPaths(env);
    const probe = (await probeMedia(ffprobePath, inputPath)) as {
      format?: { format_name?: string; duration?: string };
    };
    log.info(
      {
        inputKey: job.input_key,
        bytes: size,
        format: probe.format?.format_name,
        duration: probe.format?.duration,
      },
      "media probed successfully",
    );

    // Transcoding lands in a later stage; for now the job completes after
    // successful ingest validation.
    await setJobStatus(pool, job.id, "completed", { progress: 100 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await setJobStatus(pool, job.id, "failed", { error: message });
    log.error({ err }, "transcode job failed");
    throw err; // let pg-boss retry per queue policy
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function registerWorker(deps: WorkerDeps): Promise<void> {
  await deps.boss.work<TranscodeJobData>(
    QUEUE_TRANSCODE,
    { batchSize: 1 },
    async (jobs) => {
      for (const job of jobs) {
        const data = job.data;
        if (data?.jobId && data?.inputKey) {
          await handleTranscodeJob(deps, data);
        }
      }
    },
  );
  deps.logger.info({ queue: QUEUE_TRANSCODE }, "worker registered");
}
