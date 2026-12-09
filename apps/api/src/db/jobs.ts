import type pg from "pg";
import { JobSchema, type Job, type JobStatus } from "@streamforge/shared";
import { emitJobEvent } from "./job-events.js";

interface JobRow {
  id: string;
  status: JobStatus;
  input_key: string;
  output_prefix: string | null;
  progress: number | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

function rowToJob(row: JobRow): Job {
  return JobSchema.parse({
    id: row.id,
    status: row.status,
    inputKey: row.input_key,
    outputPrefix: row.output_prefix,
    progress: row.progress,
    error: row.error,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  });
}

export async function createJob(
  pool: pg.Pool,
  userId: string,
  mediaId: string | null,
  inputKey: string,
): Promise<Job> {
  // output_prefix is deterministic (outputs/<jobId>) so retries overwrite
  // the same keys — keeps the handler idempotent.
  const { rows } = await pool.query<JobRow>(
    `WITH new_id AS (SELECT gen_random_uuid() AS id)
     INSERT INTO jobs (id, user_id, media_id, input_key, output_prefix)
     SELECT id, $1, $2, $3, 'outputs/' || id::text FROM new_id
     RETURNING *`,
    [userId, mediaId, inputKey],
  );
  return rowToJob(rows[0]!);
}

/** Cancel a job in any non-terminal state. Returns null if not cancellable. */
export async function cancelJob(
  pool: pg.Pool,
  userId: string,
  id: string,
): Promise<Job | null> {
  const { rows, rowCount } = await pool.query<JobRow>(
    `UPDATE jobs SET status = 'cancelled'
     WHERE id = $1 AND user_id = $2
       AND status IN ('queued','probing','transcoding','packaging','failed')
     RETURNING *`,
    [id, userId],
  );
  if ((rowCount ?? 0) > 0) {
    await emitJobEvent(pool, { jobId: id, kind: "status", status: "cancelled" });
  }
  return rows[0] ? rowToJob(rows[0]) : null;
}

/** Reset a failed/dead/cancelled job back to 'queued' for a manual retry. */
export async function resetJobForRetry(
  pool: pg.Pool,
  userId: string,
  id: string,
): Promise<Job | null> {
  const { rows, rowCount } = await pool.query<JobRow>(
    `UPDATE jobs
       SET status = 'queued', progress = NULL, error = NULL
     WHERE id = $1 AND user_id = $2
       AND status IN ('failed', 'dead', 'cancelled')
     RETURNING *`,
    [id, userId],
  );
  if ((rowCount ?? 0) > 0) {
    await emitJobEvent(pool, { jobId: id, kind: "status", status: "queued" });
  }
  return rows[0] ? rowToJob(rows[0]) : null;
}

/** Ownership-scoped fetch — returns null for missing OR foreign jobs. */
export async function getJob(
  pool: pg.Pool,
  userId: string,
  id: string,
): Promise<Job | null> {
  const { rows } = await pool.query<JobRow>(
    "SELECT * FROM jobs WHERE id = $1 AND user_id = $2",
    [id, userId],
  );
  return rows[0] ? rowToJob(rows[0]) : null;
}

export async function listJobs(
  pool: pg.Pool,
  userId: string,
  limit = 50,
  status?: JobStatus,
): Promise<Job[]> {
  const { rows } = await pool.query<JobRow>(
    status
      ? "SELECT * FROM jobs WHERE user_id = $1 AND status = $3 ORDER BY created_at DESC LIMIT $2"
      : "SELECT * FROM jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2",
    status ? [userId, Math.min(Math.max(limit, 1), 200), status] : [userId, Math.min(Math.max(limit, 1), 200)],
  );
  return rows.map(rowToJob);
}
