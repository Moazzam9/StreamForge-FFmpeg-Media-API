import type PgBoss from "pg-boss";
import type { Env } from "../config/env.js";

export const QUEUE_TRANSCODE = "transcode";

/** Payload sent to the transcode queue. */
export interface TranscodeJobData {
  jobId: string;
  inputKey: string;
}

/**
 * pg-boss delivery options for transcode jobs:
 * - retryLimit = maxAttempts - 1 (pg-boss counts retries after the first try)
 * - retryBackoff gives exponential backoff on top of retryDelay
 * - expireInSeconds bounds how long a crashed worker's job stays 'active'
 *   before pg-boss expires and redelivers it (crash recovery).
 */
export function transcodeSendOptions(env: Env): PgBoss.SendOptions {
  const timeoutSec = Math.ceil(env.JOB_TIMEOUT_MS / 1000);
  return {
    retryLimit: Math.max(0, env.JOB_MAX_ATTEMPTS - 1),
    retryDelay: env.JOB_RETRY_DELAY_SECONDS,
    retryBackoff: true,
    expireInSeconds: Math.min(timeoutSec + 300, 900),
  };
}

export async function sendTranscodeJob(
  boss: PgBoss,
  env: Env,
  data: TranscodeJobData,
): Promise<string> {
  const id = await boss.send(env.TRANSCODE_QUEUE, data, transcodeSendOptions(env));
  // pg-boss returns null (not an error) when the insert is swallowed by
  // ON CONFLICT — almost always a missing pgboss.queue row. Never let a
  // route report success for a job that was never queued.
  if (id === null) {
    throw new Error(
      `pg-boss refused to enqueue job ${data.jobId} on queue '${env.TRANSCODE_QUEUE}' — queue row missing or insert conflicted`,
    );
  }
  return id;
}
