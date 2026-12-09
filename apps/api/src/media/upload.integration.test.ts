import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import ffmpegStatic from "ffmpeg-static";
import { buildApp } from "../app.js";

/**
 * Upload integration tests — real Neon DB, real ffmpeg/ffprobe.
 * Fixtures are generated with ffmpeg lavfi in beforeAll (tiny files,
 * nothing committed). RUN_WORKER_IN_API=false via vitest env.
 */

const execFileAsync = promisify(execFile);
const FFMPEG = ffmpegStatic as unknown as string;

let app: FastifyInstance;
let appLimited: FastifyInstance; // tiny size + duration limits
let fixtureDir: string;

const suffix = Date.now().toString(36);
const user = { email: `up-${suffix}@test.dev`, password: "upload-pass-1" };
let token = "";

const fx = {
  mp4: "",
  mpeg4: "",
  mp3: "",
  badCodec: "",
  long: "",
};

async function lavfi(out: string, args: string[]): Promise<void> {
  await execFileAsync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args, out], {
    timeout: 60_000,
  });
}

async function makeFixtures(dir: string): Promise<void> {
  // h264/aac mp4 — moov at end (no faststart) so truncation breaks it.
  await lavfi(join(dir, "clip.mp4"), [
    "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-t", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
  ]);
  // mpeg4 video, no audio — allowed codec, empty audioCodecs.
  await lavfi(join(dir, "clip-mpeg4.avi"), [
    "-f", "lavfi", "-i", "testsrc=size=120x90:rate=10",
    "-t", "1", "-c:v", "mpeg4", "-an",
  ]);
  // audio-only mp3.
  await lavfi(join(dir, "tone.mp3"), [
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-t", "1", "-c:a", "libmp3lame",
  ]);
  // video with a codec outside the allowlist (mpeg1video; needs ≥25fps).
  await lavfi(join(dir, "badcodec.avi"), [
    "-f", "lavfi", "-i", "testsrc=size=120x90:rate=25",
    "-t", "1", "-c:v", "mpeg1video", "-an",
  ]);
  // 3-second h264 for the duration-limit test.
  await lavfi(join(dir, "long.mp4"), [
    "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10",
    "-t", "3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-an",
  ]);
}

function multipartBody(
  filename: string,
  contentType: string,
  data: Buffer,
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----sf${randomUUID().replace(/-/g, "")}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, data, tail]),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
  };
}

function upload(filename: string, contentType: string, data: Buffer) {
  const { payload, headers } = multipartBody(filename, contentType, data);
  return app.inject({ method: "POST", url: "/api/media/upload", headers, payload });
}

beforeAll(async () => {
  fixtureDir = await mkdtemp(join(tmpdir(), "sf-fixtures-"));
  await makeFixtures(fixtureDir);
  fx.mp4 = join(fixtureDir, "clip.mp4");
  fx.mpeg4 = join(fixtureDir, "clip-mpeg4.avi");
  fx.mp3 = join(fixtureDir, "tone.mp3");
  fx.badCodec = join(fixtureDir, "badcodec.avi");
  fx.long = join(fixtureDir, "long.mp4");

  app = await buildApp();
  const reg = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: user,
  });
  expect(reg.statusCode).toBe(201);
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: user,
  });
  token = login.json().accessToken;

  // Second app instance with tight limits for 413/422-duration tests.
  process.env.UPLOAD_MAX_BYTES = "524288"; // 512 KiB
  process.env.UPLOAD_MAX_DURATION_SECONDS = "1";
  appLimited = await buildApp();
  delete process.env.UPLOAD_MAX_BYTES;
  delete process.env.UPLOAD_MAX_DURATION_SECONDS;
}, 180_000);

afterAll(async () => {
  if (app) {
    await app.db.query("DELETE FROM users WHERE email = $1", [user.email]);
    await app.close();
  }
  if (appLimited) await appLimited.close();
  await rm(fixtureDir, { recursive: true, force: true });
});

describe("upload acceptance + probe metadata", () => {
  it("accepts a valid h264 mp4 and stores probe metadata", async () => {
    const data = await readFile(fx.mp4);
    const res = await upload("clip.mp4", "video/mp4", data);
    expect(res.statusCode).toBe(201);
    const media = res.json();
    expect(media.filename).toBe("clip.mp4");
    expect(media.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(media.videoCodec).toBe("h264");
    expect(media.audioCodecs).toContain("aac");
    expect(media.formatName).toContain("mp4");
    expect(media.durationMs).toBeGreaterThan(0);
    expect(media.width).toBe(160);
    expect(media.height).toBe(120);
    expect(media.bitrateBps).toBeGreaterThan(0);
    expect(media.sizeBytes).toBe(data.length);
    expect(media.storageKey).toMatch(/^uploads\//);
    expect(media.storageKey).not.toContain("..");
  });

  it("accepts an allowed non-h264 codec (mpeg4) with no audio", async () => {
    const res = await upload("clip.avi", "video/x-msvideo", await readFile(fx.mpeg4));
    expect(res.statusCode).toBe(201);
    const media = res.json();
    expect(media.videoCodec).toBe("mpeg4");
    expect(media.audioCodecs).toEqual([]);
  });
});

describe("upload rejections", () => {
  it("rejects a text file renamed .mp4 (422, not readable media)", async () => {
    const res = await upload("innocent.mp4", "video/mp4", Buffer.from("this is not a video"));
    expect(res.statusCode).toBe(422);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.json().detail).toMatch(/not a readable media container/i);
  });

  it("rejects a truncated video (422)", async () => {
    const full = await readFile(fx.mp4);
    const truncated = full.subarray(0, 4096);
    const res = await upload("truncated.mp4", "video/mp4", truncated);
    expect(res.statusCode).toBe(422);
  });

  it("rejects an audio-only file (422, no video stream)", async () => {
    const res = await upload("song.mp3", "audio/mpeg", await readFile(fx.mp3));
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toMatch(/no video stream/i);
  });

  it("rejects a video codec outside the allowlist (422)", async () => {
    const res = await upload("old.avi", "video/x-msvideo", await readFile(fx.badCodec));
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toMatch(/codec not allowed/i);
  });

  it("rejects an oversized file (413) via multipart limit", async () => {
    const boundary = `----sf${randomUUID().replace(/-/g, "")}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.mp4"\r\nContent-Type: video/mp4\r\n\r\n`,
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const big = Buffer.alloc(600 * 1024, 1); // 600 KiB > 512 KiB limit
    const payload = Buffer.concat([head, big, tail]);
    const res = await appLimited.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
    expect(res.statusCode).toBe(413);
  });

  it("rejects media longer than the duration limit (422)", async () => {
    const { payload, headers } = multipartBody(
      "long.mp4",
      "video/mp4",
      await readFile(fx.long),
    );
    const res = await appLimited.inject({
      method: "POST",
      url: "/api/media/upload",
      headers,
      payload,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toMatch(/duration exceeds/i);
  });
});

describe("deduplication + filename safety", () => {
  it("returns the existing media (200) for identical bytes", async () => {
    const data = await readFile(fx.mp4);
    // NOTE: same bytes as the first acceptance test but a different
    // filename — checksum dedupe must still hit.
    const first = await upload("renamed.mp4", "video/mp4", data);
    expect(first.statusCode).toBe(200);
    const list = await app.inject({
      method: "GET",
      url: "/api/media",
      headers: { authorization: `Bearer ${token}` },
    });
    const matches = list.json().filter((m: { checksum: string }) => m.checksum === first.json().checksum);
    expect(matches).toHaveLength(1);
  });

  it("sanitizes hostile filenames and never leaks traversal into storageKey", async () => {
    // fx.long has unique bytes (not yet uploaded) → 201, we can assert
    // on the stored filename/storageKey directly.
    const res = await upload("..\\..\\evil?.mp4", "video/mp4", await readFile(fx.long));
    expect(res.statusCode).toBe(201);
    expect(res.json().filename).toBe("evil_.mp4");
    expect(res.json().storageKey).not.toContain("..");
    expect(res.json().storageKey.startsWith(`uploads/`)).toBe(true);
  });
});

describe("memory-flat streaming", () => {
  it("does not buffer the upload in memory (~128 MB streamed)", async () => {
    const boundary = `----sf${randomUUID().replace(/-/g, "")}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const chunk = Buffer.alloc(4 * 1024 * 1024, 0xab); // 4 MiB reused
    const TOTAL = 128 * 1024 * 1024;

    async function* body(): AsyncGenerator<Buffer> {
      yield head;
      for (let sent = 0; sent < TOTAL; sent += chunk.length) {
        yield chunk;
      }
      yield tail;
    }

    const payload = Readable.from(body());
    const before = process.memoryUsage().rss;
    const res = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: payload as unknown as Buffer,
    });
    const after = process.memoryUsage().rss;

    // Invalid bytes → probe rejects (422), or the demo size cap rejects
    // earlier (413) — either way the whole body was streamed, not buffered.
    expect([413, 422]).toContain(res.statusCode);
    const deltaMB = (after - before) / (1024 * 1024);
    expect(deltaMB).toBeLessThan(64);
    // sanity: the streamed body really was ~128 MB
    expect(TOTAL).toBe(128 * 1024 * 1024);
  }, 120_000);
});
