import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import ffmpegStatic from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";
import { LocalDriver } from "../storage/local.js";
import { parseProbe, runFfprobe } from "../media/probe.js";
import { transcodeAndUpload, TranscodeCancelledError } from "./index.js";

/**
 * Real-ffmpeg integration tests — generates tiny lavfi fixtures,
 * transcodes them end-to-end into HLS, validates with ffprobe.
 */

const execFileAsync = promisify(execFile);
const FFMPEG = ffmpegStatic as unknown as string;
const FFPROBE = ffprobeStatic.path;

let fixtureDir: string;
let storageDir: string;
let storage: LocalDriver;

const fx = { hd: "", small: "", long: "" };

async function lavfi(out: string, args: string[]): Promise<void> {
  await execFileAsync(
    FFMPEG,
    ["-hide_banner", "-loglevel", "error", "-y", ...args, out],
    { timeout: 120_000 },
  );
}

beforeAll(async () => {
  fixtureDir = await mkdtemp(join(tmpdir(), "sf-tc-fixtures-"));
  storageDir = await mkdtemp(join(tmpdir(), "sf-tc-storage-"));
  storage = new LocalDriver({ rootDir: storageDir });

  // 10s 720p h264/aac — exercises the 360p downscale path.
  fx.hd = join(fixtureDir, "hd.mp4");
  await lavfi(fx.hd, [
    "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-t", "10", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
  ]);

  // 5s 240p — below the 360p cap; must NOT be upscaled.
  fx.small = join(fixtureDir, "small.mp4");
  await lavfi(fx.small, [
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-t", "5", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
  ]);

  // 60s 720p — long enough to still be running when we abort.
  fx.long = join(fixtureDir, "long.mp4");
  await lavfi(fx.long, [
    "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30",
    "-t", "60", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-an",
  ]);
}, 300_000);

afterAll(async () => {
  await rm(fixtureDir, { recursive: true, force: true });
  await rm(storageDir, { recursive: true, force: true });
});

async function readStored(key: string): Promise<string> {
  const buf = await storage.getObject(key);
  return buf.toString("utf8");
}

/** LocalDriver root + storage key → path ffmpeg/ffprobe can open.
 *  Forward slashes: ffmpeg's HLS demuxer resolves segment URLs
 *  incorrectly against backslash base paths on Windows. */
function storedPath(key: string): string {
  return `${storageDir.split(sep).join("/")}/${key}`;
}

describe("transcode engine", () => {
  it("produces a valid HLS ladder for a 720p source (360p only)", async () => {
    const result = await transcodeAndUpload({
      ffmpegPath: FFMPEG,
      ffprobePath: FFPROBE,
      inputPath: fx.hd,
      outputPrefix: "test/hd",
      storage,
    });

    expect(result.renditions).toHaveLength(1);
    const r = result.renditions[0]!;
    expect(r.height).toBe(360);
    expect(r.width).toBe(640); // 1280 * 360/720
    expect(r.segmentCount).toBeGreaterThanOrEqual(2); // 10s / 6s
    expect(r.bandwidth).toBeGreaterThan(0);
    expect(result.posterKey).toBe("test/hd/poster.jpg");
    expect(result.masterKey).toBe("test/hd/master.m3u8");

    // Master playlist structure.
    const master = await readStored(result.masterKey);
    expect(master).toContain("#EXTM3U");
    expect(master).toContain("#EXT-X-STREAM-INF");
    expect(master).toContain("RESOLUTION=640x360");
    expect(master).toContain("360p/index.m3u8");

    // Variant playlist: ffprobe can demux it (HLS) and reports h264.
    const variantProbe = parseProbe(
      await runFfprobe(FFPROBE, storedPath(result.renditions[0]!.playlistKey)),
    );
    expect(variantProbe.videoCodec).toBe("h264");
    expect(variantProbe.durationMs).toBeGreaterThan(8000);

    // First media segment is a valid mpegts stream.
    const segKey = `test/hd/360p/seg_000.ts`;
    const segProbe = parseProbe(
      await runFfprobe(FFPROBE, storedPath(segKey)),
    );
    expect(segProbe.videoCodec).toBe("h264");
    expect(segProbe.durationMs).toBeGreaterThan(4000);

    // Poster is a real JPEG.
    const posterHead = (await storage.getObject(result.posterKey)).subarray(0, 3);
    expect([...posterHead]).toEqual([0xff, 0xd8, 0xff]);
  }, 300_000);

  it("does not upscale a 240p source — single native-height rendition", async () => {
    const result = await transcodeAndUpload({
      ffmpegPath: FFMPEG,
      ffprobePath: FFPROBE,
      inputPath: fx.small,
      outputPrefix: "test/small",
      storage,
    });
    expect(result.renditions).toHaveLength(1);
    expect(result.renditions[0]!.name).toBe("240p");
    expect(result.renditions[0]!.height).toBe(240);
    const master = await readStored(result.masterKey);
    expect(master).toContain("RESOLUTION=320x240");
  }, 300_000);

  it("kills ffmpeg on cancel — no orphan process, temp dir removed", async () => {
    // Private work root: other suites transcode in parallel and share
    // os.tmpdir(), so scanning it would flag THEIR in-flight dirs.
    const workRoot = await mkdtemp(join(tmpdir(), "sf-tc-work-"));
    const before = new Set(await readdir(workRoot));

    const ac = new AbortController();
    const children: ChildProcess[] = [];
    const progress: number[] = [];

    const promise = transcodeAndUpload({
      ffmpegPath: FFMPEG,
      ffprobePath: FFPROBE,
      inputPath: fx.long,
      outputPrefix: "test/cancel",
      storage,
      signal: ac.signal,
      onSpawn: (c) => children.push(c),
      onProgress: (p) => progress.push(p),
      workDirRoot: workRoot,
    });

    // Abort while the first rendition is still encoding.
    await new Promise((r) => setTimeout(r, 2500));
    ac.abort();

    await expect(promise).rejects.toBeInstanceOf(TranscodeCancelledError);
    expect(children.length).toBeGreaterThan(0);
    // The rejection only resolves after 'close', so the child is dead.
    for (const c of children) {
      expect(c.killed || c.exitCode !== null).toBe(true);
    }
    expect(progress.length).toBeGreaterThan(0);

    // No temp dirs leaked.
    const after = await readdir(workRoot);
    const leaked = after.filter((d) => !before.has(d));
    expect(leaked).toEqual([]);
    await rm(workRoot, { recursive: true, force: true });
  }, 300_000);
});
