#!/usr/bin/env node
/**
 * StreamForge transcode CLI — manual testing without the queue.
 *
 *   npm run transcode -- <input-file> [output-dir]
 *
 * Runs the real engine (probe → HLS ladder → poster) against the local
 * storage driver rooted at <output-dir> (default: ./transcode-out).
 */
import { resolve } from "node:path";
import { resolveFfmpegPaths } from "../ffmpeg/paths.js";
import { LocalDriver } from "../storage/local.js";
import { transcodeAndUpload } from "./engine.js";

async function main(): Promise<void> {
  const [inputArg, outArg] = process.argv.slice(2);
  if (!inputArg) {
    console.error("usage: npm run transcode -- <input-file> [output-dir]");
    process.exit(2);
  }
  const inputPath = resolve(inputArg);
  const outDir = resolve(outArg ?? "./transcode-out");

  const { ffmpegPath, ffprobePath } = resolveFfmpegPaths({
    FFMPEG_PATH: process.env.FFMPEG_PATH,
    FFPROBE_PATH: process.env.FFPROBE_PATH,
  });

  const storage = new LocalDriver({ rootDir: outDir });
  const prefix = `out/${inputArg.split(/[\\/]/).pop() ?? "input"}`;

  console.log(`input : ${inputPath}`);
  console.log(`output: ${outDir}/${prefix}`);
  console.log(`ffmpeg: ${ffmpegPath}`);

  const result = await transcodeAndUpload({
    ffmpegPath,
    ffprobePath,
    inputPath,
    outputPrefix: prefix,
    storage,
    onProgress: (pct) => {
      process.stdout.write(`\rprogress: ${pct}%   `);
    },
  });
  process.stdout.write("\n");

  console.log("done.");
  console.log(`  master : ${outDir}/${result.masterKey}`);
  console.log(`  poster : ${outDir}/${result.posterKey}`);
  for (const r of result.renditions) {
    console.log(
      `  ${r.name}: ${r.width}x${r.height}, ${r.segmentCount} segments, ` +
        `${Math.round(r.bandwidth / 1000)} kbps → ${outDir}/${r.playlistKey}`,
    );
  }
  console.log(
    `  source: ${result.width}x${result.height} ${result.videoCodec}, ` +
      `${result.durationMs ?? "?"}ms — elapsed ${result.elapsedMs}ms`,
  );
}

main().catch((err) => {
  console.error("transcode failed:", err);
  process.exit(1);
});
