import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import ffmpegStatic from "ffmpeg-static";
import { buildApp } from "../app.js";
import { createMedia } from "../db/media.js";

/**
 * Stage 8 demo-mode + demo-safe limits, against real Neon + ffmpeg.
 * appDemo  → DEMO_MODE=true (config endpoint, demo-login)
 * appLim   → tight upload/job/TTL limits
 * appPlain → DEMO_MODE off (demo-login must 404)
 */

const execFileAsync = promisify(execFile);
const FFMPEG = ffmpegStatic as unknown as string;

let appDemo: FastifyInstance;
let appLim: FastifyInstance;
let appPlain: FastifyInstance;
let fixtureDir: string;

const fx = { small: "", small2: "", big: "" };
const suffix = Date.now().toString(36);

async function lavfi(out: string, args: string[]): Promise<void> {
  await execFileAsync(
    FFMPEG,
    ["-hide_banner", "-loglevel", "error", "-y", ...args, out],
    { timeout: 60_000 },
  );
}

function multipart(
  filename: string,
  data: Buffer,
  token: string,
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----sf${randomUUID().replace(/-/g, "")}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: video/mp4\r\n\r\n`,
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

async function registerAndToken(
  app: FastifyInstance,
  email: string,
): Promise<string> {
  const password = "demo-test-pass-1";
  const reg = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password },
  });
  expect(reg.statusCode).toBe(201);
  return reg.json().accessToken as string;
}

beforeAll(async () => {
  fixtureDir = await mkdtemp(join(tmpdir(), "sf-demo-fixtures-"));
  fx.small = join(fixtureDir, "small.mp4"); // 160x120 — inside 200x150 cap
  fx.small2 = join(fixtureDir, "small2.mp4"); // distinct bytes, same size class
  fx.big = join(fixtureDir, "big.mp4"); // 320x240 — over the cap
  for (const [out, src] of [
    [fx.small, "testsrc=size=160x120:rate=10"],
    [fx.small2, "testsrc2=size=160x120:rate=10"],
    [fx.big, "testsrc=size=320x240:rate=10"],
  ] as const) {
    await lavfi(out, [
      "-f", "lavfi", "-i", src,
      "-t", "1", "-c:v", "libx264", "-preset", "ultrafast",
      "-pix_fmt", "yuv420p", "-an",
    ]);
  }

  // Dedicated demo identity — NEVER the real demo@streamforge.dev, whose
  // seeded media must survive test cleanup.
  process.env.DEMO_MODE = "true";
  process.env.DEMO_USER_EMAIL = `demo-${suffix}@test.dev`;
  appDemo = await buildApp();
  // Explicit "false", not delete — deleting lets loadEnvFile re-inject
  // DEMO_MODE=true from .env for every app built afterwards in this worker.
  process.env.DEMO_MODE = "false";
  delete process.env.DEMO_USER_EMAIL;

  process.env.UPLOAD_MAX_WIDTH_PX = "200";
  process.env.UPLOAD_MAX_HEIGHT_PX = "150";
  process.env.QUOTA_MAX_UPLOADS_PER_DAY = "1";
  process.env.MAX_CONCURRENT_JOBS = "1";
  process.env.MEDIA_TTL_HOURS = "24";
  appLim = await buildApp();
  delete process.env.UPLOAD_MAX_WIDTH_PX;
  delete process.env.UPLOAD_MAX_HEIGHT_PX;
  delete process.env.QUOTA_MAX_UPLOADS_PER_DAY;
  delete process.env.MEDIA_TTL_HOURS;
  // Restore the suite-wide value — deleting would let .env's MAX_CONCURRENT_JOBS=2
  // leak into apps built later in this worker and cause spurious 429s.
  process.env.MAX_CONCURRENT_JOBS = "0";

  appPlain = await buildApp();
}, 240_000);

afterAll(async () => {
  for (const app of [appDemo, appLim, appPlain]) {
    if (!app) continue;
    // Only this file's users — a broad '%@test.dev' sweep would delete
    // users owned by concurrently-running suites (FK violations).
    await app.db.query("DELETE FROM users WHERE email LIKE $1", [
      `%-${suffix}@test.dev`,
    ]);
    await app.close();
  }
  await rm(fixtureDir, { recursive: true, force: true });
});

describe("demo mode", () => {
  it("GET /api/config exposes demoMode only when enabled", async () => {
    const on = await appDemo.inject({ method: "GET", url: "/api/config" });
    expect(on.statusCode).toBe(200);
    expect(on.json().demoMode).toBe(true);
    expect(on.json().demoEmail).toBe(`demo-${suffix}@test.dev`);

    const off = await appPlain.inject({ method: "GET", url: "/api/config" });
    expect(off.json().demoMode).toBe(false);
    expect(off.json().demoEmail).toBeUndefined();
  });

  it("POST /api/auth/demo-login signs in the demo user when DEMO_MODE=true", async () => {
    const res = await appDemo.inject({
      method: "POST",
      url: "/api/auth/demo-login",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.email).toBe(`demo-${suffix}@test.dev`);
    expect(res.json().accessToken).toBeTruthy();
    // httpOnly cookies set for cookie-based auth (SSE/EventSource).
    const cookies = res.cookies;
    expect(cookies.some((c) => c.name === "sf_access")).toBe(true);
    expect(cookies.some((c) => c.name === "sf_refresh")).toBe(true);
  });

  it("demo-login is idempotent — second call still works", async () => {
    const res = await appDemo.inject({
      method: "POST",
      url: "/api/auth/demo-login",
    });
    expect(res.statusCode).toBe(200);
  });

  it("POST /api/auth/demo-login is 404 when DEMO_MODE is off", async () => {
    const res = await appPlain.inject({
      method: "POST",
      url: "/api/auth/demo-login",
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("demo-safe upload limits", () => {
  it("rejects video over the resolution cap (422, friendly message)", async () => {
    const token = await registerAndToken(appLim, `res-${suffix}@test.dev`);
    const { payload, headers } = multipart(
      "big.mp4",
      await readFile(fx.big),
      token,
    );
    const res = await appLim.inject({
      method: "POST",
      url: "/api/media/upload",
      headers,
      payload,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toMatch(/resolution .* exceeds limit/i);
  });

  it("accepts video inside the resolution cap and stamps expiresAt", async () => {
    const token = await registerAndToken(appLim, `ok-${suffix}@test.dev`);
    const { payload, headers } = multipart(
      "small.mp4",
      await readFile(fx.small),
      token,
    );
    const res = await appLim.inject({
      method: "POST",
      url: "/api/media/upload",
      headers,
      payload,
    });
    expect(res.statusCode).toBe(201);
    const media = res.json();
    expect(media.expiresAt).not.toBeNull();
    const ttlMs = new Date(media.expiresAt).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(ttlMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 60_000);
  });

  it("enforces the per-user daily upload quota (429)", async () => {
    const email = `day-${suffix}@test.dev`;
    const token = await registerAndToken(appLim, email);
    // First upload of the day succeeds (QUOTA_MAX_UPLOADS_PER_DAY=1).
    const first = multipart("a.mp4", await readFile(fx.small), token);
    const r1 = await appLim.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: first.headers,
      payload: first.payload,
    });
    // Second upload — different bytes (no dedupe hit) — hits the quota.
    const second = multipart("b.mp4", await readFile(fx.small2), token);
    const r2 = await appLim.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: second.headers,
      payload: second.payload,
    });
    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(429);
    expect(r2.json().detail).toMatch(/daily upload limit/i);
  });

  it("enforces the global concurrent-job cap (429, friendly)", async () => {
    const email = `cap-${suffix}@test.dev`;
    const token = await registerAndToken(appLim, email);
    const { rows: urows } = await appLim.db.query<{ id: string }>(
      "SELECT id FROM users WHERE email = $1",
      [email],
    );
    const userId = urows[0]!.id;

    // Occupy the single global slot with an in-flight job for this user.
    const busy = await createMedia(appLim.db, userId, {
      storageKey: `uploads/fake-${randomUUID()}.mp4`,
      filename: "busy.mp4",
      sizeBytes: 1,
    });
    await appLim.db.query(
      `INSERT INTO jobs (user_id, media_id, input_key, output_prefix, status)
       VALUES ($1, $2, $3, 'outputs/x', 'transcoding')`,
      [userId, busy.id, busy.storageKey],
    );

    // A second media + job attempt must hit the global cap.
    const media2 = await createMedia(appLim.db, userId, {
      storageKey: `uploads/fake2-${randomUUID()}.mp4`,
      filename: "fake2.mp4",
      sizeBytes: 1,
    });
    const res = await appLim.inject({
      method: "POST",
      url: "/api/jobs",
      headers: { authorization: `Bearer ${token}` },
      payload: { mediaId: media2.id },
    });
    expect(res.statusCode).toBe(429);
    expect(res.json().detail).toMatch(/server is busy/i);
  });

  it("seeded/protected media cannot be deleted (409)", async () => {
    const email = `prot-${suffix}@test.dev`;
    const token = await registerAndToken(appLim, email);
    const { rows } = await appLim.db.query<{ id: string }>(
      "SELECT id FROM users WHERE email = $1",
      [email],
    );
    const media = await createMedia(appLim.db, rows[0]!.id, {
      storageKey: `seed/samples/protected-${randomUUID()}.mp4`,
      filename: "protected.mp4",
      sizeBytes: 10,
      protected: true,
    });
    const res = await appLim.inject({
      method: "DELETE",
      url: `/api/media/${media.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatch(/cannot be deleted/i);
    // Row still exists.
    const check = await appLim.db.query("SELECT 1 FROM media WHERE id = $1", [
      media.id,
    ]);
    expect(check.rowCount).toBe(1);
  });
});
