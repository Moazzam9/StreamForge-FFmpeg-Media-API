import type { JobStatus } from "@streamforge/shared";

/** Statuses where the job still occupies pipeline capacity (quota counts these + retry-pending 'failed'). */
export const IN_FLIGHT_STATUSES: readonly JobStatus[] = [
  "queued",
  "probing",
  "transcoding",
  "packaging",
];

/** Statuses the cancel watcher / cancel endpoint treat as abortable. */
export const CANCELLABLE_STATUSES: readonly JobStatus[] = [
  ...IN_FLIGHT_STATUSES,
  "failed", // failed-but-retry-pending can still be cancelled
];

/** Terminal states — the handler must never touch these (idempotency guard). */
export const TERMINAL_STATUSES: readonly JobStatus[] = [
  "completed",
  "dead",
  "cancelled",
];

/** States from which a manual retry is allowed. */
export const RETRYABLE_STATUSES: readonly JobStatus[] = [
  "failed",
  "dead",
  "cancelled",
];

export function isTerminal(status: JobStatus): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function canCancel(status: JobStatus): boolean {
  return (CANCELLABLE_STATUSES as readonly string[]).includes(status);
}

export function canRetry(status: JobStatus): boolean {
  return (RETRYABLE_STATUSES as readonly string[]).includes(status);
}

export type FailureDisposition = "retry" | "dead" | "cancelled";

/**
 * Decide what a failed attempt means for the job row:
 * - 'cancelled': the job was cancelled (by user) while running — leave status alone.
 * - 'dead': permanent failure OR attempts exhausted — dead-letter state.
 * - 'retry': transient failure with attempts remaining — status 'failed',
 *   pg-boss backoff will redeliver.
 */
export function failureDisposition(input: {
  currentStatus: JobStatus;
  attemptNo: number;
  maxAttempts: number;
  permanent: boolean;
}): FailureDisposition {
  if (input.currentStatus === "cancelled") return "cancelled";
  if (input.permanent || input.attemptNo >= input.maxAttempts) return "dead";
  return "retry";
}

/** Status written when an attempt starts (from queued/failed/dead→queued→…). */
export function attemptStartStatus(): JobStatus {
  return "probing";
}
