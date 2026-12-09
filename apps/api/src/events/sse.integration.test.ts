import http from "node:http";
import type { AddressInfo } from "node:net";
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
import { createJob } from "../db/jobs.js";
import { createMedia, type Media } from "../db/media.js";
import { transcodeSendOptions } from "../queue/queues.js";
import { registerWorker } from "../worker/index.js";
import { createLogger } from "../plugins/logger.js";

// Dedicated queue so this file's worker never races the other integration
// suites (vitest runs test files in parallel).
process.env.TRANSCODE_QUEUE = "transcode-sse-test";

/**
 * SSE integration tests — real HTTP server + real LISTEN/NOTIFY fan-out.
 * Auth uses the httpOnly `sf_access` cookie exactly like browser EventSource.
 */

const execFileAsync = promisify(execFile);
const FFMPEG = ffmpegStatic as unknown as string;

interface SseMessage {
  id: number;
  event: string;
  data: Record<string, unknown> | null;
}

interface SseHandle {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  messages: SseMessage[];
  /** Resolves when the server closes the stream (or the socket dies). */
  done: Promise<void>;
  close: () => void;
}

function parseSseChunk(chunk: string): SseMessage | null {
  let id: number | null = null;
  let event = "message";
  let data = "";
  let hasData = false;
  for (const line of chunk.split("\n")) {
    if (line.startsWith(":")) continue; // heartbeat comment
    if (line.startsWith("id:")) id = Number(line.slice(3).trim());
    else if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      data += line.slice(5).trimStart();
      hasData = true;
    }
  }
  if (!hasData) return null;
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(data) as Record<string, unknown>;
  } catch {
    parsed = { raw: data };
  }
  return { id: id ?? 0, event, data: parsed };
}

function openSse(
  port: number,
  jobId: string,
  headers: Record<string, string> = {},
  path = "/api/v1/jobs",
): Promise<SseHandle> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: `${path}/${jobId}/events`,
        headers,
      },
      (res) => {
        const messages: SseMessage[] = [];
        let buf = "";
        const done = new Promise<void>((d) => {
          res.on("end", () => d());
          res.on("close", () => d());
        });
        res.on("data", (chunk: string) => {
          buf += chunk;
          let i: number;
          while ((i = buf.indexOf("\n\n")) !== -1) {
            const msg = parseSseChunk(buf.slice(0, i));
            buf = buf.slice(i + 2);
            if (msg) messages.push(msg);
          }
        });
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          messages,
          done,
          close: () => req.destroy(),
        });
      },
    );
    req.on("error", reject);
  });
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`timeout waiting for ${what}`)), ms),
    ),
  ]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let app: FastifyInstance;
let app2: FastifyInstance;
let port1 = 0;
let port2 = 0;
let fixtureDir: string;
let media: Media;
let accessCookie = "";
let accessToken = "";
let userId = "";
let user2Id = "";
let user2Cookie = "";

async function lavfi(out: string, args: string[]): Promise<void> {
  await execFileAsync(
    FFMPEG,
    ["-hide_banner", "-loglevel", "error", "-y", ...args, out],
    { timeout: 120_000 },
  );
}

async function enqueue(): Promise<string> {
  const job = await createJob(app.db, userId, media.id, media.storageKey);
  await app.boss.send(
    app.env.TRANSCODE_QUEUE,
    { jobId: job.id, inputKey: job.inputKey },
    transcodeSendOptions(app.env),
  );
  return job.id;
}

function statuses(msgs: SseMessage[]): (string | null)[] {
  return msgs.map((m) => (m.data?.status as string | null) ?? null);
}

beforeAll(async () => {
  app = await buildApp();
  app2 = await buildApp(); // second independent API instance (own LISTEN conn)
  await app.listen({ port: 0, host: "127.0.0.1" });
  await app2.listen({ port: 0, host: "127.0.0.1" });
  port1 = (app.server.address() as AddressInfo).port;
  port2 = (app2.server.address() as AddressInfo).port;

  fixtureDir = await mkdtemp(join(tmpdir(), "sf-sse-fixtures-"));
  const clipPath = join(fixtureDir, "clip.mp4");
  await lavfi(clipPath, [
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-t", "4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
  ]);
  const clipBuf = await readFile(clipPath);
  const clipKey = `test-inputs/${randomUUID()}-sse.mp4`;
  await app.storage.putObject(clipKey, clipBuf, "video/mp4");

  const suffix = Date.now().toString(36);
  const reg = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email: `sse-${suffix}@test.dev`, password: "sse-pass-1" },
  });
  expect(reg.statusCode).toBe(201);
  const body = reg.json<{ user: { id: string }; accessToken: string }>();
  userId = body.user.id;
  accessToken = body.accessToken;
  const setCookie = reg.headers["set-cookie"];
  const cookieHeader = Array.isArray(setCookie) ? setCookie.join(";") : String(setCookie ?? "");
  accessCookie = /sf_access=([^;]+)/.exec(cookieHeader)?.[1] ?? "";
  expect(accessCookie).not.toBe("");

  const reg2 = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email: `sse2-${suffix}@test.dev`, password: "sse-pass-2" },
  });
  expect(reg2.statusCode).toBe(201);
  user2Id = reg2.json<{ user: { id: string } }>().user.id;
  const setCookie2 = reg2.headers["set-cookie"];
  const cookieHeader2 = Array.isArray(setCookie2) ? setCookie2.join(";") : String(setCookie2 ?? "");
  user2Cookie = /sf_access=([^;]+)/.exec(cookieHeader2)?.[1] ?? "";

  media = await createMedia(app.db, userId, {
    storageKey: clipKey,
    filename: "clip.mp4",
    contentType: "video/mp4",
    sizeBytes: clipBuf.length,
  });

  await registerWorker({
    pool: app.db,
    boss: app.boss,
    storage: app.storage,
    env: app.env,
    logger: createLogger(app.env),
  });
});

afterAll(async () => {
  await app.db.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
    [userId, user2Id],
  ]);
  await rm(fixtureDir, { recursive: true, force: true });
  await app.close();
  await app2.close();
});

describe("SSE job events", () => {
  it("streams ordered events through completion; progress is monotonic", async () => {
    // Create the job but DON'T enqueue yet — open the stream first so we
    // observe the full lifecycle from 'queued'.
    const job = await createJob(app.db, userId, media.id, media.storageKey);
    const stream = await openSse(port1, job.id, {
      cookie: `sf_access=${accessCookie}`,
    });
    expect(stream.statusCode).toBe(200);
    expect(String(stream.headers["content-type"])).toContain("text/event-stream");
    expect(stream.headers["x-accel-buffering"]).toBe("no");
    expect(stream.headers["cache-control"]).toContain("no-cache");

    await app.boss.send(
      app.env.TRANSCODE_QUEUE,
      { jobId: job.id, inputKey: job.inputKey },
      transcodeSendOptions(app.env),
    );

    await withTimeout(stream.done, 120_000, "stream close on completion");

    const msgs = stream.messages;
    expect(msgs.length).toBeGreaterThanOrEqual(4);
    // Snapshot first (status event), then live events — ids strictly increase.
    const ids = msgs.map((m) => m.id);
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i]!).toBeGreaterThan(ids[i - 1]!);
    }
    // Full lifecycle observed.
    const seen = new Set(statuses(msgs));
    for (const s of ["queued", "probing", "transcoding", "packaging", "completed"]) {
      expect(seen.has(s)).toBe(true);
    }
    // Progress monotonic non-decreasing and ends at 100.
    const progresses = msgs
      .map((m) => m.data?.progress as number | null)
      .filter((p): p is number => typeof p === "number");
    expect(progresses.length).toBeGreaterThan(0);
    for (let i = 1; i < progresses.length; i++) {
      expect(progresses[i]!).toBeGreaterThanOrEqual(progresses[i - 1]!);
    }
    expect(progresses[progresses.length - 1]).toBe(100);
    // Terminal event closes the stream.
    const last = msgs[msgs.length - 1]!;
    expect(last.data?.status).toBe("completed");
    expect(last.data?.progress).toBe(100);
  }, 150_000);

  it("resume with Last-Event-ID loses and duplicates nothing", async () => {
    const jobId = await enqueue();

    // First connection: read until we're mid-transcode, then drop.
    const s1 = await openSse(port1, jobId, {
      cookie: `sf_access=${accessCookie}`,
    });
    expect(s1.statusCode).toBe(200);
    const deadline = Date.now() + 60_000;
    while (
      !s1.messages.some((m) => m.data?.status === "transcoding") &&
      Date.now() < deadline
    ) {
      await sleep(100);
    }
    expect(s1.messages.some((m) => m.data?.status === "transcoding")).toBe(true);
    const lastId = s1.messages[s1.messages.length - 1]!.id;
    s1.close();

    // Reconnect with the client's cursor — must replay exactly the durable
    // events after lastId, then stay live to completion.
    const s2 = await openSse(port1, jobId, {
      cookie: `sf_access=${accessCookie}`,
      "last-event-id": String(lastId),
    });
    expect(s2.statusCode).toBe(200);
    await withTimeout(s2.done, 120_000, "resumed stream close");

    // No event at/below the cursor was redelivered; ids strictly increase.
    for (const m of s2.messages) {
      expect(m.id).toBeGreaterThan(lastId);
    }
    const ids2 = s2.messages.map((m) => m.id);
    for (let i = 1; i < ids2.length; i++) {
      expect(ids2[i]!).toBeGreaterThan(ids2[i - 1]!);
    }
    expect(s2.messages[s2.messages.length - 1]!.data?.status).toBe("completed");

    // Strongest check: SSE2's delivered ids == every durable event after
    // lastId — proves no loss and no duplication against the DB source of
    // truth.
    const { rows } = await app.db.query<{ id: string }>(
      "SELECT id FROM job_events WHERE job_id = $1 AND id > $2 ORDER BY id",
      [jobId, lastId],
    );
    expect(ids2).toEqual(rows.map((r) => Number(r.id)));
  }, 150_000);

  it("rejects missing auth (401) and cross-user access (404)", async () => {
    const job = await createJob(app.db, userId, media.id, media.storageKey);

    // No credentials at all.
    const anon = await openSse(port1, job.id);
    expect(anon.statusCode).toBe(401);
    expect(String(anon.headers["content-type"])).toContain("application/problem+json");
    await anon.done;

    // Valid auth but a different user → ownership-scoped 404, never a stream.
    const foreign = await openSse(port1, job.id, {
      cookie: `sf_access=${user2Cookie}`,
    });
    expect(foreign.statusCode).toBe(404);
    await foreign.done;

    // Bearer token still works for non-browser clients.
    const bearer = await openSse(port1, job.id, {
      authorization: `Bearer ${accessToken}`,
    });
    expect(bearer.statusCode).toBe(200);
    expect(String(bearer.headers["content-type"])).toContain("text/event-stream");
    bearer.close();
    await bearer.done;
  }, 60_000);

  it("two API instances stream the same job side by side", async () => {
    const jobId = await enqueue();

    const a = await openSse(port1, jobId, {
      cookie: `sf_access=${accessCookie}`,
    });
    const b = await openSse(port2, jobId, {
      cookie: `sf_access=${accessCookie}`,
    });
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);

    await withTimeout(a.done, 120_000, "instance-1 stream close");
    await withTimeout(b.done, 120_000, "instance-2 stream close");

    for (const s of [a, b]) {
      const st = statuses(s.messages);
      expect(st).toContain("transcoding");
      expect(st[st.length - 1]).toBe("completed");
      const last = s.messages[s.messages.length - 1]!;
      expect(last.data?.progress).toBe(100);
      // ids strictly increasing within each stream
      const ids = s.messages.map((m) => m.id);
      for (let i = 1; i < ids.length; i++) {
        expect(ids[i]!).toBeGreaterThan(ids[i - 1]!);
      }
    }
  }, 150_000);
});
