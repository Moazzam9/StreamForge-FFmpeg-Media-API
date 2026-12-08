import type { Rendition } from "./ladder.js";

export interface BuildArgsOptions {
  /** Absolute path to the input media file. */
  inputPath: string;
  /** Absolute directory that will hold this rendition's HLS output. */
  outputDir: string;
  rendition: Rendition;
  /** Source pixel height — scale filter is only added when downscaling. */
  sourceHeight: number | null;
  /** Whether the source has an audio stream to map. */
  hasAudio: boolean;
  /** HLS segment length in seconds. */
  segmentSeconds: number;
  /** x264 preset — "ultrafast" is mandatory on the production host. */
  preset: string;
  /** x264 thread count — 1 on the production host. */
  threads: number;
}

/**
 * Build the ffmpeg argument array for one HLS rendition.
 * Argument array only — never a shell string (injection-safe).
 * Emits `-progress pipe:1 -nostats` so the runner can parse percent.
 */
export function buildFfmpegArgs(opts: BuildArgsOptions): string[] {
  const { inputPath, outputDir, rendition, sourceHeight, hasAudio } = opts;
  const args: string[] = [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-sn",
    "-dn",
  ];

  if (hasAudio) {
    args.push("-map", "0:a:0", "-c:a", "aac", "-b:a", "128k", "-ac", "2");
  } else {
    args.push("-an");
  }

  // Downscale only — never upscale a small source.
  if (sourceHeight !== null && sourceHeight > rendition.height) {
    args.push("-vf", `scale=-2:${rendition.height}`);
  }

  args.push(
    "-c:v",
    "libx264",
    "-preset",
    opts.preset,
    "-threads",
    String(opts.threads),
    "-filter_threads",
    String(opts.threads),
    // Keyframe every segmentSeconds so segments start on keyframes.
    "-force_key_frames",
    `expr:gte(t,n_forced*${opts.segmentSeconds})`,
    "-f",
    "hls",
    "-hls_time",
    String(opts.segmentSeconds),
    "-hls_playlist_type",
    "vod",
    "-hls_flags",
    "independent_segments",
    "-hls_segment_filename",
    `${outputDir}/seg_%03d.ts`,
    `${outputDir}/index.m3u8`,
    "-progress",
    "pipe:1",
    "-nostats",
  );
  return args;
}

/** ffmpeg args for a single poster frame. */
export function buildPosterArgs(opts: {
  inputPath: string;
  outputPath: string;
  /** Seek position in seconds (clamped inside the clip). */
  atSeconds: number;
}): string[] {
  return [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-ss",
    String(Math.max(0, opts.atSeconds)),
    "-i",
    opts.inputPath,
    "-frames:v",
    "1",
    "-q:v",
    "3",
    opts.outputPath,
  ];
}
