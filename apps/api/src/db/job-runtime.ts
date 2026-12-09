import type pg from "pg";
import type { JobStatus } from "@streamforge/shared";
import type { TranscodeRenditionResult } from "../transcode/engine.js";
import { emitJobEvent, type JobEventKind } from "./job-events.js";

export interface JobRuntimeRow {
  id: string;
  user_id: string | null;
  media_id: string | null;
  status: JobStatus;
  input_key: string;
  output_prefix: string | null;
  progress: number | null;
  error: string | null;
}

export async function getJobRuntimeRow(
  pool: pg.Pool,
  id: string,
): Promise<JobRuntimeRow | null> {
  const { rows } = await pool.query<JobRuntimeRow>(
    `SELECT id, user_id, media_id, status, input_key, output_prefix,
            progress, error
     FROM jobs WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/**
 * Phase/status update. Guarded so it can never resurrect a terminal or
 * cancelled job (a cancel landing mid-flight must stick).
 */
export async function setJobPhase(
  pool: pg.Pool,
  jobId: string,
  status: JobStatus,
  fields: { progress?: number | null; error?: string | null } = {},
  kind: JobEventKind = "status",
): Promise<void> {
  const progress = fields.progress ?? null;
  const { rowCount } = await pool.query(
    `UPDATE jobs
       SET status = $2,
           progress = COALESCE($3, progress),
           error = COALESCE($4, error)
     WHERE id = $1
       AND status NOT IN ('completed', 'dead', 'cancelled')`,
    [jobId, status, progress, fields.error ?? null],
  );
  // Only emit when the row actually changed — a guarded-out update (job
  // cancelled/terminal mid-flight) must not produce a stale event.
  if ((rowCount ?? 0) > 0) {
    await emitJobEvent(pool, {
      jobId,
      kind,
      status,
      progress,
      message: fields.error ?? null,
    });
  }
}

/** Insert the next attempt row; returns its id and attempt number.
 *  Any prior 'running' attempt is orphaned (the advisory lock guarantees no
 *  live handler owns it) — mark it failed before inserting. */
export async function startAttempt(
  pool: pg.Pool,
  jobId: string,
  workerId: string,
): Promise<{ id: string; attemptNo: number }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE job_attempts
         SET status = 'failed', error = 'superseded by newer attempt',
             finished_at = now()
       WHERE job_id = $1 AND status = 'running'`,
      [jobId],
    );
    const { rows } = await client.query<{ id: string; attempt_no: number }>(
      `INSERT INTO job_attempts (job_id, attempt_no, worker_id)
       SELECT $1, COALESCE(MAX(attempt_no), 0) + 1, $2
       FROM job_attempts WHERE job_id = $1
       RETURNING id, attempt_no`,
      [jobId, workerId],
    );
    await client.query("COMMIT");
    return { id: rows[0]!.id, attemptNo: rows[0]!.attempt_no };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function finishAttempt(
  pool: pg.Pool,
  attemptId: string,
  status: "succeeded" | "failed" | "cancelled",
  error?: string,
): Promise<void> {
  await pool.query(
    `UPDATE job_attempts
       SET status = $2, error = $3, finished_at = now()
     WHERE id = $1`,
    [attemptId, status, error ?? null],
  );
}

export async function completeJob(pool: pg.Pool, jobId: string): Promise<void> {
  const { rowCount } = await pool.query(
    `UPDATE jobs SET status = 'completed', progress = 100, error = NULL
     WHERE id = $1 AND status NOT IN ('completed', 'dead', 'cancelled')`,
    [jobId],
  );
  if ((rowCount ?? 0) > 0) {
    await emitJobEvent(pool, {
      jobId,
      kind: "status",
      status: "completed",
      progress: 100,
    });
  }
}

/** Record a failed attempt: 'failed' (retry pending) or 'dead' (DLQ). */
export async function recordJobFailure(
  pool: pg.Pool,
  jobId: string,
  status: "failed" | "dead",
  error: string,
): Promise<void> {
  const message = error.slice(0, 4000);
  const { rowCount } = await pool.query(
    `UPDATE jobs SET status = $2, error = $3
     WHERE id = $1 AND status NOT IN ('completed', 'cancelled', 'dead')`,
    [jobId, status, message],
  );
  if ((rowCount ?? 0) > 0) {
    await emitJobEvent(pool, {
      jobId,
      kind: "error",
      status,
      message,
    });
  }
}

/** Idempotent: replace any prior rendition rows for the job, then insert. */
export async function saveRenditions(
  pool: pg.Pool,
  jobId: string,
  mediaId: string | null,
  results: TranscodeRenditionResult[],
  codecs: string | null,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM renditions WHERE job_id = $1", [jobId]);
    for (const r of results) {
      await client.query(
        `INSERT INTO renditions
           (job_id, media_id, variant, playlist_key, bandwidth, width, height, codecs)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (job_id, variant) DO NOTHING`,
        [
          jobId,
          mediaId,
          r.name,
          r.playlistKey,
          r.bandwidth > 0 ? r.bandwidth : null,
          r.width,
          r.height,
          codecs,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** IDs of the given jobs currently in 'cancelled' state (cancel watcher). */
export async function listCancelledAmong(
  pool: pg.Pool,
  jobIds: string[],
): Promise<string[]> {
  if (jobIds.length === 0) return [];
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM jobs WHERE status = 'cancelled' AND id = ANY($1::uuid[])",
    [jobIds],
  );
  return rows.map((r) => r.id);
}

/**
 * Crash recovery: jobs stuck in an active phase past `staleMs` (no progress
 * updates) are reset to 'queued' so they can be re-enqueued by the caller.
 * Returns the re-queued job ids.
 */
export async function recoverStaleJobs(
  pool: pg.Pool,
  staleMs: number,
): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `UPDATE jobs
       SET status = 'queued', error = NULL
     WHERE status IN ('probing', 'transcoding', 'packaging')
       AND updated_at < now() - ($1 || ' milliseconds')::interval
     RETURNING id`,
    [String(staleMs)],
  );
  return rows.map((r) => r.id);
}

/**
 * Jobs stuck 'queued' with NO live pg-boss delivery — e.g. boss.send()
 * returned null during a queue outage, or the delivery expired with
 * retries exhausted. These rows still count against the global concurrency
 * cap, so without recovery they block all new jobs forever.
 * `olderThanMs` is a grace period so we never race a send that just
 * committed its pgboss.job row.
 */
export async function listQueuedJobsMissingDelivery(
  pool: pg.Pool,
  queueName: string,
  olderThanMs: number,
): Promise<Array<{ id: string; input_key: string }>> {
  const { rows } = await pool.query<{ id: string; input_key: string }>(
    `SELECT j.id, j.input_key
       FROM jobs j
      WHERE j.status = 'queued'
        AND j.updated_at < now() - ($2 || ' milliseconds')::interval
        AND NOT EXISTS (
          SELECT 1 FROM pgboss.job p
           WHERE p.name = $1
             AND p.state IN ('created', 'retry', 'active')
             AND p.data->>'jobId' = j.id::text
        )`,
    [queueName, String(olderThanMs)],
  );
  return rows;
}

/** Mark 'running' attempts older than staleMs as failed (worker died). */
export async function sweepStaleAttempts(
  pool: pg.Pool,
  staleMs: number,
): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE job_attempts
       SET status = 'failed', error = 'worker lost', finished_at = now()
     WHERE status = 'running'
       AND started_at < now() - ($1 || ' milliseconds')::interval`,
    [String(staleMs)],
  );
  return rowCount ?? 0;
}
