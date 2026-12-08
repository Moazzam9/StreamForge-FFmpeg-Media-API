import { resolve } from "node:path";
import ffmpegStatic from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";
import type { Env } from "../config/env.js";

export interface FfmpegPaths {
  ffmpegPath: string;
  ffprobePath: string;
}

/**
 * Resolve FFmpeg/ffprobe binary locations.
 * FFMPEG_PATH / FFPROBE_PATH env vars take precedence; otherwise the
 * ffmpeg-static / ffprobe-static bundled binaries are used.
 */
export function resolveFfmpegPaths(
  env: Pick<Env, "FFMPEG_PATH" | "FFPROBE_PATH">,
): FfmpegPaths {
  const bundledFfmpeg =
    typeof ffmpegStatic === "string" ? ffmpegStatic : null;
  const ffmpegPath = env.FFMPEG_PATH || bundledFfmpeg;
  const ffprobePath = env.FFPROBE_PATH || ffprobeStatic.path;

  if (!ffmpegPath) {
    throw new Error(
      "ffmpeg-static did not provide a binary path and FFMPEG_PATH is unset.",
    );
  }
  if (!ffprobePath) {
    throw new Error(
      "ffprobe-static did not provide a binary path and FFPROBE_PATH is unset.",
    );
  }

  return {
    ffmpegPath: resolve(ffmpegPath),
    ffprobePath: resolve(ffprobePath),
  };
}
