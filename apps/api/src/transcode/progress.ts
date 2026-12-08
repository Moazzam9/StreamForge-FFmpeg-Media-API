/**
 * Parser for ffmpeg `-progress pipe:1` output.
 *
 * ffmpeg emits periodic blocks of `key=value` lines; the fields we care
 * about are `out_time_us` (microseconds, despite historical naming) and
 * `progress=continue|end`. Percentage = out_time / duration.
 */

export interface ProgressState {
  /** Microseconds encoded so far (from out_time_us / out_time_ms). */
  outTimeUs: number;
  /** ffmpeg's progress phase marker. */
  phase: "continue" | "end" | null;
  /** Parsed key=value pairs from the latest block. */
  fields: Record<string, string>;
}

const TIME_KEYS = ["out_time_us", "out_time_ms"] as const;

/**
 * Feed one stdout chunk; returns updated state (or null if the chunk
 * contained no recognised progress data).
 */
export function parseProgressChunk(
  chunk: string,
  state: ProgressState,
): ProgressState | null {
  const fields: Record<string, string> = {};
  let sawData = false;
  for (const line of chunk.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    fields[key] = value;
    sawData = true;
  }
  if (!sawData) return null;

  const next: ProgressState = { ...state, fields };
  for (const key of TIME_KEYS) {
    const raw = fields[key];
    if (raw !== undefined) {
      const us = Number.parseInt(raw, 10);
      if (Number.isFinite(us)) next.outTimeUs = us;
    }
  }
  if (fields.progress === "end" || fields.progress === "continue") {
    next.phase = fields.progress;
  }
  return next;
}

/** Fraction complete in [0,1]; clamps and treats `progress=end` as 1. */
export function progressFraction(
  state: ProgressState,
  durationSec: number,
): number {
  if (state.phase === "end" || durationSec <= 0) {
    return state.phase === "end" ? 1 : 0;
  }
  const elapsedSec = state.outTimeUs / 1_000_000;
  return Math.min(1, Math.max(0, elapsedSec / durationSec));
}
