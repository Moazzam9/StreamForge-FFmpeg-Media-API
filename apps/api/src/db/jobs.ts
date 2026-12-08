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
  inputKey: string,
): Promise<Job> {
  const { rows } = await pool.query<JobRow>(
    `INSERT INTO jobs (input_key) VALUES ($1) RETURNING *`,
    [inputKey],
  );
  return rowToJob(rows[0]!);
}

export async function getJob(pool: pg.Pool, id: string): Promise<Job | null> {
  const { rows } = await pool.query<JobRow>(
    "SELECT * FROM jobs WHERE id = $1",
    [id],
  );
  return rows[0] ? rowToJob(rows[0]) : null;
}

export async function listJobs(
  pool: pg.Pool,
  limit = 50,
): Promise<Job[]> {
  const { rows } = await pool.query<JobRow>(
    "SELECT * FROM jobs ORDER BY created_at DESC LIMIT $1",
    [Math.min(Math.max(limit, 1), 200)],
  );
  return rows.map(rowToJob);
}
