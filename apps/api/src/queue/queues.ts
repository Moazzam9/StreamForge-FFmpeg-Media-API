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
): Promise<string | null> {
  return boss.send(env.TRANSCODE_QUEUE, data, transcodeSendOptions(env));
}
