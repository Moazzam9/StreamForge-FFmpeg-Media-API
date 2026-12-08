import { describe, expect, it } from "vitest";
import { selectRenditions, MAX_RENDITION_HEIGHT } from "./ladder.js";
import { buildFfmpegArgs, buildPosterArgs } from "./command.js";
import {
  parseProgressChunk,
  progressFraction,
  type ProgressState,
} from "./progress.js";

describe("selectRenditions", () => {
  it("caps tall sources at 360p", () => {
    expect(selectRenditions(1080)).toEqual([{ name: "360p", height: 360 }]);
    expect(selectRenditions(720)).toEqual([{ name: "360p", height: 360 }]);
    expect(MAX_RENDITION_HEIGHT).toBe(360);
  });

  it("never upscales small sources — uses native even height", () => {
    expect(selectRenditions(240)).toEqual([{ name: "240p", height: 240 }]);
    expect(selectRenditions(360)).toEqual([{ name: "360p", height: 360 }]);
    expect(selectRenditions(181)).toEqual([{ name: "180p", height: 180 }]);
  });

  it("falls back to 360p when height is unknown", () => {
    expect(selectRenditions(null)).toEqual([{ name: "360p", height: 360 }]);
    expect(selectRenditions(undefined)).toEqual([{ name: "360p", height: 360 }]);
  });
});

describe("buildFfmpegArgs", () => {
  const base = {
    inputPath: "/tmp/in.mp4",
    outputDir: "/tmp/out/360p",
    rendition: { name: "360p", height: 360 },
    sourceHeight: 720,
    hasAudio: true,
    segmentSeconds: 6,
    preset: "ultrafast",
    threads: 1,
  };

  it("produces an argument array with production-safe flags", () => {
    const args = buildFfmpegArgs(base);
    expect(args).toContain("ultrafast");
    expect(args).toContain("-threads");
    expect(args[args.indexOf("-threads") + 1]).toBe("1");
    expect(args).toContain("libx264");
    expect(args).toContain("aac");
    expect(args).toContain("-hls_time");
    expect(args[args.indexOf("-hls_time") + 1]).toBe("6");
    expect(args).toContain("-progress");
    expect(args[args.indexOf("-progress") + 1]).toBe("pipe:1");
    // output playlist path present
    expect(args.some((a) => a.endsWith("index.m3u8"))).toBe(true);
    // never a shell string
    expect(args.every((a) => typeof a === "string")).toBe(true);
  });

  it("adds scale filter only when downscaling", () => {
    const down = buildFfmpegArgs(base);
    expect(down).toContain("scale=-2:360");

    const same = buildFfmpegArgs({ ...base, sourceHeight: 360 });
    expect(same).not.toContain("scale=-2:360");

    const small = buildFfmpegArgs({
      ...base,
      sourceHeight: 240,
      rendition: { name: "240p", height: 240 },
    });
    expect(small.some((a) => a.startsWith("scale="))).toBe(false);
  });

  it("omits audio mapping when source has none", () => {
    const args = buildFfmpegArgs({ ...base, hasAudio: false });
    expect(args).toContain("-an");
    expect(args).not.toContain("aac");
  });

  it("builds poster args as a single-frame grab", () => {
    const args = buildPosterArgs({
      inputPath: "/tmp/in.mp4",
      outputPath: "/tmp/poster.jpg",
      atSeconds: 1,
    });
    expect(args).toContain("-frames:v");
    expect(args[args.indexOf("-frames:v") + 1]).toBe("1");
    expect(args[args.length - 1]).toBe("/tmp/poster.jpg");
  });
});

describe("progress parser", () => {
  const empty: ProgressState = { outTimeUs: 0, phase: null, fields: {} };

  it("parses out_time_us blocks into a fraction", () => {
    let s = empty;
    const chunk =
      "frame=120\nfps=24.0\nout_time_us=5000000\nout_time_ms=5000000\nprogress=continue\n";
    s = parseProgressChunk(chunk, s)!;
    expect(s.outTimeUs).toBe(5_000_000);
    expect(s.phase).toBe("continue");
    expect(progressFraction(s, 10)).toBeCloseTo(0.5);
  });

  it("clamps at 1 and reports 1 on progress=end", () => {
    let s = empty;
    s = parseProgressChunk("out_time_us=999999999\nprogress=continue\n", s)!;
    expect(progressFraction(s, 10)).toBe(1);
    s = parseProgressChunk("progress=end\n", s)!;
    expect(progressFraction(s, 10)).toBe(1);
  });

  it("accumulates state across successive chunks", () => {
    // The runner only emits complete lines, but state must persist
    // across chunks (out_time in one block, progress= in the next).
    let s = empty;
    s = parseProgressChunk("out_time_us=2000000\n", s)!;
    s = parseProgressChunk("progress=continue\n", s)!;
    expect(s.phase).toBe("continue");
    expect(progressFraction(s, 4)).toBeCloseTo(0.5);
  });

  it("returns null for non-progress output", () => {
    expect(parseProgressChunk("some random stderr line\n", empty)).toBeNull();
  });
});
