import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Env } from "../config/env.js";
import { HttpError } from "../plugins/errors.js";
import { resolveFfmpegPaths } from "../ffmpeg/paths.js";

const execFileAsync = promisify(execFile);

export interface ProbeResult {
  formatName: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodecs: string[];
  bitrateBps: number | null;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    bit_rate?: string;
  };
  streams?: FfprobeStream[];
}

/** Run ffprobe on a file (argument array — never a shell string). */
export async function runFfprobe(ffprobePath: string, file: string): Promise<FfprobeOutput> {
  const { stdout } = await execFileAsync(
    ffprobePath,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
    { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as FfprobeOutput;
}

/** Parse raw ffprobe JSON into normalized probe metadata. */
export function parseProbe(raw: FfprobeOutput): ProbeResult {
  const video = raw.streams?.find((s) => s.codec_type === "video");
  const audioCodecs = (raw.streams ?? [])
    .filter((s) => s.codec_type === "audio" && s.codec_name)
    .map((s) => s.codec_name!);
  const durationSec = raw.format?.duration
    ? Number.parseFloat(raw.format.duration)
    : NaN;
  const bitrate = raw.format?.bit_rate
    ? Number.parseInt(raw.format.bit_rate, 10)
    : NaN;
  return {
    formatName: raw.format?.format_name ?? null,
    durationMs: Number.isFinite(durationSec)
      ? Math.round(durationSec * 1000)
      : null,
    width: video?.width ?? null,
    height: video?.height ?? null,
    videoCodec: video?.codec_name ?? null,
    audioCodecs,
    bitrateBps: Number.isFinite(bitrate) ? bitrate : null,
  };
}

/** Probe + parse + validate a media file. Throws HttpError(422) on rejection. */
export async function probeAndValidate(
  env: Pick<
    Env,
    | "FFPROBE_PATH"
    | "ALLOWED_VIDEO_CODECS"
    | "UPLOAD_MAX_DURATION_SECONDS"
    | "UPLOAD_MAX_WIDTH_PX"
    | "UPLOAD_MAX_HEIGHT_PX"
  >,
  file: string,
): Promise<ProbeResult> {
  const { ffprobePath } = resolveFfmpegPaths(env);
  let raw: FfprobeOutput;
  try {
    raw = await runFfprobe(ffprobePath, file);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new HttpError(
      422,
      "Unprocessable Entity",
      `file is not a readable media container: ${detail}`,
    );
  }

  const probe = parseProbe(raw);
  if (!probe.videoCodec) {
    throw new HttpError(
      422,
      "Unprocessable Entity",
      "file contains no video stream",
    );
  }
  const allowed = new Set(env.ALLOWED_VIDEO_CODECS);
  if (!allowed.has(probe.videoCodec.toLowerCase())) {
    throw new HttpError(
      422,
      "Unprocessable Entity",
      `video codec not allowed: ${probe.videoCodec}`,
    );
  }
  const maxMs = env.UPLOAD_MAX_DURATION_SECONDS * 1000;
  if (probe.durationMs !== null && probe.durationMs > maxMs) {
    throw new HttpError(
      422,
      "Unprocessable Entity",
      `media duration exceeds limit of ${env.UPLOAD_MAX_DURATION_SECONDS}s`,
    );
  }
  if (
    (env.UPLOAD_MAX_WIDTH_PX > 0 && (probe.width ?? 0) > env.UPLOAD_MAX_WIDTH_PX) ||
    (env.UPLOAD_MAX_HEIGHT_PX > 0 && (probe.height ?? 0) > env.UPLOAD_MAX_HEIGHT_PX)
  ) {
    throw new HttpError(
      422,
      "Unprocessable Entity",
      `resolution ${probe.width ?? "?"}x${probe.height ?? "?"} exceeds limit of ${env.UPLOAD_MAX_WIDTH_PX}x${env.UPLOAD_MAX_HEIGHT_PX}px`,
    );
  }
  return probe;
}
