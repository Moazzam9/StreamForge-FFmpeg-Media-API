import type pg from "pg";
import { JobSchema, type Job, type JobStatus } from "@streamforge/shared";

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
  const { rows } = await pool.query<JobRow>(
    `INSERT INTO jobs (user_id, media_id, input_key) VALUES ($1, $2, $3) RETURNING *`,
    [userId, mediaId, inputKey],
  );
  return rowToJob(rows[0]!);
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
): Promise<Job[]> {
  const { rows } = await pool.query<JobRow>(
    "SELECT * FROM jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2",
    [userId, Math.min(Math.max(limit, 1), 200)],
  );
  return rows.map(rowToJob);
}
