import type pg from "pg";
import type { JobStatus } from "@streamforge/shared";

export const JOB_EVENTS_CHANNEL = "sf_job_events";

export type JobEventKind = "progress" | "status" | "error";

export interface JobEventInput {
  jobId: string;
  kind: JobEventKind;
  status?: JobStatus | string | null;
  progress?: number | null;
  message?: string | null;
}

/**
 * Persist a job event and NOTIFY listeners in ONE statement — the row is
 * committed before the notification is delivered, so a LISTENing API can
 * always replay it. Best-effort callers may .catch() the result.
 */
export async function emitJobEvent(
  pool: pg.Pool | pg.PoolClient,
  e: JobEventInput,
): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    `WITH ins AS (
       INSERT INTO job_events (job_id, kind, status, progress, message)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, job_id, kind, status, progress, message
     )
     SELECT pg_notify($6, row_to_json(ins)::text), id
     FROM ins`,
    [
      e.jobId,
      e.kind,
      e.status ?? null,
      e.progress ?? null,
      e.message ?? null,
      JOB_EVENTS_CHANNEL,
    ],
  );
  return Number(rows[0]!.id);
}
