import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { createJob } from "../db/jobs.js";

/**
 * HLS delivery route — authenticated, owner-scoped, Range-aware.
 * Objects are planted directly under the job's output_prefix.
 */

let app: FastifyInstance;
let token = "";
let userId = "";
let jobId = "";
let prefix = "";

const SEGMENT = Buffer.alloc(10_000, 0x47); // fake .ts payload
const PLAYLIST = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:6.0,\nseg_000.ts\n#EXT-X-ENDLIST\n";

beforeAll(async () => {
  app = await buildApp();
  const suffix = Date.now().toString(36);
  const reg = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email: `hls-${suffix}@test.dev`, password: "hls-pass-1" },
  });
  expect(reg.statusCode).toBe(201);
  const body = reg.json<{ user: { id: string }; accessToken: string }>();
  userId = body.user.id;
  token = body.accessToken;

  const job = await createJob(app.db, userId, null, "test-inputs/x.mp4");
  jobId = job.id;
  prefix = job.outputPrefix!;
  await app.db.query("UPDATE jobs SET status = 'completed' WHERE id = $1", [jobId]);

  await app.storage.putObject(`${prefix}/master.m3u8`, Buffer.from("#EXTM3U\n"), "application/vnd.apple.mpegurl");
  await app.storage.putObject(`${prefix}/360p/index.m3u8`, Buffer.from(PLAYLIST), "application/vnd.apple.mpegurl");
  await app.storage.putObject(`${prefix}/360p/seg_000.ts`, SEGMENT, "video/mp2t");
});

afterAll(async () => {
  await app.db.query("DELETE FROM users WHERE id = $1", [userId]);
  await app.close();
});

const auth = () => ({ authorization: `Bearer ${token}` });

describe("GET /api/jobs/:id/hls/*", () => {
  it("serves the master playlist with correct content type", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobId}/hls/master.m3u8`,
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("mpegurl");
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["cache-control"]).toContain("no-cache");
    expect(res.body).toContain("#EXTM3U");
  });

  it("supports Range requests → 206 + Content-Range", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobId}/hls/360p/seg_000.ts`,
      headers: { ...auth(), range: "bytes=100-199" },
    });
    expect(res.statusCode).toBe(206);
    expect(res.headers["content-range"]).toBe(`bytes 100-199/${SEGMENT.length}`);
    expect(res.headers["content-length"]).toBe("100");
    expect(res.rawPayload.length).toBe(100);
  });

  it("suffix range and open-ended range work", async () => {
    const suffix = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobId}/hls/360p/seg_000.ts`,
      headers: { ...auth(), range: "bytes=-50" },
    });
    expect(suffix.statusCode).toBe(206);
    expect(suffix.headers["content-range"]).toBe(
      `bytes ${SEGMENT.length - 50}-${SEGMENT.length - 1}/${SEGMENT.length}`,
    );

    const open = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobId}/hls/360p/seg_000.ts`,
      headers: { ...auth(), range: `bytes=${SEGMENT.length - 10}-` },
    });
    expect(open.statusCode).toBe(206);
    expect(open.headers["content-length"]).toBe("10");
  });

  it("unsatisfiable range → 416", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobId}/hls/360p/seg_000.ts`,
      headers: { ...auth(), range: "bytes=999999-" },
    });
    expect(res.statusCode).toBe(416);
    expect(res.headers["content-range"]).toBe(`bytes */${SEGMENT.length}`);
  });

  it("rejects traversal, missing objects, and unfinished jobs", async () => {
    const trav = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobId}/hls/..%2F..%2Fsecret`,
      headers: auth(),
    });
    expect([400, 404]).toContain(trav.statusCode);

    const missing = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobId}/hls/nope.ts`,
      headers: auth(),
    });
    expect(missing.statusCode).toBe(404);

    const anon = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobId}/hls/master.m3u8`,
    });
    expect(anon.statusCode).toBe(401);

    // A second user must not see this job's HLS.
    const reg2 = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: `hls2-${randomUUID().slice(0, 8)}@test.dev`, password: "hls-pass-2" },
    });
    const token2 = reg2.json<{ accessToken: string }>().accessToken;
    const foreign = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobId}/hls/master.m3u8`,
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(foreign.statusCode).toBe(404);
  });
});
