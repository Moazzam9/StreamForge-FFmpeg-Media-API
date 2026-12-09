import { createReadStream } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { StorageDriver } from "../storage/driver.js";
import { resolveFfmpegPaths } from "../ffmpeg/paths.js";
import { parseProbe, runFfprobe, type ProbeResult } from "../media/probe.js";
import { buildFfmpegArgs, buildPosterArgs } from "./command.js";
import { selectRenditions, type Rendition } from "./ladder.js";
import {
  parseProgressChunk,
  progressFraction,
  type ProgressState,
} from "./progress.js";
import { runFfmpeg } from "./runner.js";

/** Production-safe defaults for the 0.1 CPU / 512 MB host. */
export const PRODUCTION_PRESET = "ultrafast";
export const PRODUCTION_THREADS = 1;
export const SEGMENT_SECONDS = 6;
export const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;

export interface TranscodeOptions {
  ffmpegPath: string;
  ffprobePath: string;
  /** Local path to the source media file. */
  inputPath: string;
  /** Pre-probed source metadata — skips the internal ffprobe run. */
  sourceProbe?: ProbeResult;
  /** Storage key prefix for outputs, e.g. "outputs/<jobId>". */
  outputPrefix: string;
  storage: StorageDriver;
  preset?: string;
  threads?: number;
  segmentSeconds?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Exposes each spawned ffmpeg child (tests/supervision). */
  onSpawn?: (child: ChildProcess) => void;
  /** Called with overall progress 0-100. */
  onProgress?: (percent: number) => void;
  /** Parent dir for the ffmpeg work dir (default: os.tmpdir()). Tests use
   *  a private root so leak checks aren't confused by parallel suites. */
  workDirRoot?: string;
}

export interface TranscodeRenditionResult {
  name: string;
  height: number;
  width: number;
  playlistKey: string;
  segmentCount: number;
  bandwidth: number;
}

export interface TranscodeResult {
  masterKey: string;
  posterKey: string;
  renditions: TranscodeRenditionResult[];
  durationMs: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  elapsedMs: number;
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFilesRecursive(p)));
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

function even(n: number): number {
  return Math.max(2, n - (n % 2));
}

/** Predict output width for a rendition (aspect preserved, even). */
function renditionWidth(
  sourceWidth: number | null,
  sourceHeight: number | null,
  rendition: Rendition,
): number {
  if (sourceWidth === null || sourceHeight === null || sourceHeight <= 0) {
    return even(rendition.height * 16 / 9);
  }
  if (sourceHeight <= rendition.height) return even(sourceWidth);
  return even(Math.round((sourceWidth * rendition.height) / sourceHeight));
}

/**
 * Transcode a local media file into an HLS VOD ladder + poster and upload
 * every artifact to the storage driver. All ffmpeg work happens in a
 * temp dir that is always removed.
 */
export async function transcodeAndUpload(
  opts: TranscodeOptions,
): Promise<TranscodeResult> {
  const started = Date.now();
  const preset = opts.preset ?? PRODUCTION_PRESET;
  const threads = opts.threads ?? PRODUCTION_THREADS;
  const segmentSeconds = opts.segmentSeconds ?? SEGMENT_SECONDS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // 1. Probe the source for duration / geometry / audio presence
  //    (skipped when the caller already probed during the 'probing' phase).
  const probe =
    opts.sourceProbe ??
    parseProbe(await runFfprobe(opts.ffprobePath, opts.inputPath));
  if (!probe.videoCodec) {
    throw new Error("input has no video stream");
  }
  const durationSec = (probe.durationMs ?? 0) / 1000;
  const hasAudio = probe.audioCodecs.length > 0;

  const renditions = selectRenditions(probe.height);
  const totalSteps = renditions.length + 1; // + poster
  let completedSteps = 0;
  const report = (stepFraction: number) => {
    const pct = Math.min(
      100,
      Math.round(((completedSteps + stepFraction) / totalSteps) * 100),
    );
    opts.onProgress?.(pct);
  };

  const workDir = await mkdtemp(
    join(opts.workDirRoot ?? tmpdir(), "sf-transcode-"),
  );
  const hlsDir = join(workDir, "hls");
  try {
    const renditionResults: TranscodeRenditionResult[] = [];

    // 2. One ffmpeg run per rendition (sequential — single-CPU host).
    for (const rendition of renditions) {
      const rDir = join(hlsDir, rendition.name);
      await mkdir(rDir, { recursive: true });

      const args = buildFfmpegArgs({
        inputPath: opts.inputPath,
        outputDir: rDir,
        rendition,
        sourceHeight: probe.height,
        hasAudio,
        segmentSeconds,
        preset,
        threads,
      });

      // Wire -progress output to overall percent.
      let state: ProgressState = {
        outTimeUs: 0,
        phase: null,
        fields: {},
      };
      const onStdout = (chunk: string) => {
        const next = parseProgressChunk(chunk, state);
        if (next) {
          state = next;
          report(progressFraction(state, durationSec));
        }
      };

      await runFfmpeg({
        ffmpegPath: opts.ffmpegPath,
        args,
        timeoutMs,
        onStdout,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.onSpawn ? { onSpawn: opts.onSpawn } : {}),
      });
      completedSteps += 1;
      report(0); // flush completed-step boundary

      // Measure real output size → bandwidth estimate for the master playlist.
      const files = await listFilesRecursive(rDir);
      let bytes = 0;
      for (const f of files) bytes += (await stat(f)).size;
      const bandwidth =
        durationSec > 0 ? Math.ceil((bytes * 8) / durationSec) : 0;
      const segments = files.filter((f) => f.endsWith(".ts"));

      renditionResults.push({
        name: rendition.name,
        height: rendition.height,
        width: renditionWidth(probe.width, probe.height, rendition),
        playlistKey: "", // filled after prefix is known
        segmentCount: segments.length,
        bandwidth,
      });
    }

    // 3. Poster frame (~10% into the clip, capped at 1s).
    const posterPath = join(hlsDir, "poster.jpg");
    const posterAt = Math.min(1, durationSec * 0.1);
    await runFfmpeg({
      ffmpegPath: opts.ffmpegPath,
      args: buildPosterArgs({
        inputPath: opts.inputPath,
        outputPath: posterPath,
        atSeconds: posterAt,
      }),
      timeoutMs: Math.min(timeoutMs, 60_000),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onSpawn ? { onSpawn: opts.onSpawn } : {}),
    });
    completedSteps += 1;
    report(1);

    // 4. Master playlist referencing each variant.
    const masterLines = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-INDEPENDENT-SEGMENTS",
      ...renditionResults.map(
        (r) =>
          `#EXT-X-STREAM-INF:BANDWIDTH=${r.bandwidth},RESOLUTION=${r.width}x${r.height}\n${r.name}/index.m3u8`,
      ),
      "",
    ];
    await writeFile(join(hlsDir, "master.m3u8"), masterLines.join("\n"));

    // 5. Upload every artifact under outputPrefix.
    const prefix = opts.outputPrefix.replace(/\/+$/, "");
    const allFiles = await listFilesRecursive(hlsDir);
    const uploadedKeys: string[] = [];
    for (const file of allFiles) {
      const rel = relative(hlsDir, file).split(sep).join("/");
      const key = `${prefix}/${rel}`;
      await opts.storage.putStream(key, createReadStream(file), contentTypeFor(rel));
      uploadedKeys.push(key);
    }

    for (const r of renditionResults) {
      r.playlistKey = `${prefix}/${r.name}/index.m3u8`;
    }
    const posterKey = `${prefix}/poster.jpg`;
    const masterKey = `${prefix}/master.m3u8`;

    return {
      masterKey,
      posterKey,
      renditions: renditionResults,
      durationMs: probe.durationMs,
      width: probe.width,
      height: probe.height,
      videoCodec: probe.videoCodec,
      elapsedMs: Date.now() - started,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function contentTypeFor(relPath: string): string {
  if (relPath.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (relPath.endsWith(".ts")) return "video/mp2t";
  if (relPath.endsWith(".jpg") || relPath.endsWith(".jpeg")) return "image/jpeg";
  return "application/octet-stream";
}

/** Convenience: resolve ffmpeg/ffprobe paths from env-like input. */
export function resolveTranscodePaths(env: {
  FFMPEG_PATH?: string;
  FFPROBE_PATH?: string;
}): { ffmpegPath: string; ffprobePath: string } {
  return resolveFfmpegPaths(env);
}
