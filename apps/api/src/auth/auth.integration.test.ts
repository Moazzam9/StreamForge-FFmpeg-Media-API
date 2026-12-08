import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";

/**
 * Integration tests — run against the real DATABASE_URL from .env.
 * Requires RUN_WORKER_IN_API=false (set via vitest env) so queued jobs
 * stay active for quota assertions. Test users are deleted in afterAll
 * (cascades refresh_tokens, media, jobs).
 */

let app: FastifyInstance;
const suffix = Date.now().toString(36);
const userA = { email: `a-${suffix}@test.dev`, password: "correct-horse-1" };
const userB = { email: `b-${suffix}@test.dev`, password: "correct-horse-2" };

interface AuthBody {
  user: { id: string; email: string };
  accessToken: string;
  accessTokenExpiresIn: number;
}

function refreshCookieFrom(res: { cookies?: { name: string; value: string }[] }): string | undefined {
  return res.cookies?.find((c) => c.name === "sf_refresh")?.value;
}

async function registerUser(email: string, password: string) {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password },
  });
  return res;
}

async function loginUser(email: string, password: string) {
  return app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password },
  });
}

beforeAll(async () => {
  app = await buildApp();
});

afterAll(async () => {
  await app.db.query("DELETE FROM users WHERE email = ANY($1)", [
    [userA.email, userB.email],
  ]);
  await app.close();
});

describe("auth flows", () => {
  let accessTokenA: string;
  let refreshA: string;

  it("register returns user + access token + refresh cookie", async () => {
    const res = await registerUser(userA.email, userA.password);
    expect(res.statusCode).toBe(201);
    const body = res.json<AuthBody>();
    expect(body.user.email).toBe(userA.email);
    expect(body.accessToken).toBeTruthy();
    expect(body.accessTokenExpiresIn).toBe(900);
    refreshA = refreshCookieFrom(res)!;
    expect(refreshA).toBeTruthy();
    const setCookie = res.headers["set-cookie"];
    expect(String(setCookie)).toContain("HttpOnly");
    expect(String(setCookie)).toContain("SameSite=Lax");
    accessTokenA = body.accessToken;
  });

  it("rejects duplicate registration", async () => {
    const res = await registerUser(userA.email, "another-pass-1");
    expect(res.statusCode).toBe(409);
    expect(res.headers["content-type"]).toContain("application/problem+json");
  });

  it("login succeeds with correct password, fails with wrong one", async () => {
    const ok = await loginUser(userA.email, userA.password);
    expect(ok.statusCode).toBe(200);
    expect(ok.json<AuthBody>().accessToken).toBeTruthy();

    const bad = await loginUser(userA.email, "wrong-password");
    expect(bad.statusCode).toBe(401);
    expect(bad.json().title).toBe("Unauthorized");

    const unknown = await loginUser(`nobody-${suffix}@test.dev`, "whatever-1");
    expect(unknown.statusCode).toBe(401);
  });

  it("GET /api/auth/me requires and accepts a Bearer token", async () => {
    const noAuth = await app.inject({ method: "GET", url: "/api/auth/me" });
    expect(noAuth.statusCode).toBe(401);

    const res = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${accessTokenA}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().email).toBe(userA.email);
  });

  it("refresh rotates the token; old token reuse revokes everything", async () => {
    const r1 = await app.inject({
      method: "POST",
      url: "/api/auth/refresh",
      cookies: { sf_refresh: refreshA },
    });
    expect(r1.statusCode).toBe(200);
    const rotated = refreshCookieFrom(r1)!;
    expect(rotated).not.toBe(refreshA);

    // Reuse of the OLD token → reuse detection → all user tokens revoked.
    const reuse = await app.inject({
      method: "POST",
      url: "/api/auth/refresh",
      cookies: { sf_refresh: refreshA },
    });
    expect(reuse.statusCode).toBe(401);

    // Even the freshly rotated token is now revoked.
    const after = await app.inject({
      method: "POST",
      url: "/api/auth/refresh",
      cookies: { sf_refresh: rotated },
    });
    expect(after.statusCode).toBe(401);
  });

  it("logout revokes the refresh token", async () => {
    const login = await loginUser(userA.email, userA.password);
    const refreshTok = refreshCookieFrom(login)!;

    const out = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { sf_refresh: refreshTok },
    });
    expect(out.statusCode).toBe(204);

    const after = await app.inject({
      method: "POST",
      url: "/api/auth/refresh",
      cookies: { sf_refresh: refreshTok },
    });
    expect(after.statusCode).toBe(401);
  });
});

describe("cross-user isolation", () => {
  let tokenA: string;
  let tokenB: string;
  let mediaAId: string;
  let jobAId: string;

  beforeAll(async () => {
    const la = await loginUser(userA.email, userA.password);
    tokenA = la.json<AuthBody>().accessToken;

    await registerUser(userB.email, userB.password);
    const lb = await loginUser(userB.email, userB.password);
    tokenB = lb.json<AuthBody>().accessToken;

    // Put a real object in storage, then register media as user A.
    const key = `test/${suffix}/clip.mp4`;
    await app.storage.putObject(key, Buffer.from("fake-video-bytes"));
    const media = await app.inject({
      method: "POST",
      url: "/api/media",
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        storageKey: key,
        filename: "clip.mp4",
        contentType: "video/mp4",
        sizeBytes: 16,
      },
    });
    expect(media.statusCode).toBe(201);
    mediaAId = media.json().id;

    const job = await app.inject({
      method: "POST",
      url: "/api/jobs",
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { mediaId: mediaAId },
    });
    expect(job.statusCode).toBe(201);
    jobAId = job.json().id;
  });

  it("user B cannot read user A's media or job (404, not 403 — no existence leak)", async () => {
    const m = await app.inject({
      method: "GET",
      url: `/api/media/${mediaAId}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(m.statusCode).toBe(404);

    const j = await app.inject({
      method: "GET",
      url: `/api/jobs/${jobAId}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(j.statusCode).toBe(404);

    const list = await app.inject({
      method: "GET",
      url: "/api/jobs",
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(list.json().find((j: { id: string }) => j.id === jobAId)).toBeUndefined();
  });

  it("user B cannot create a job on user A's media", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/jobs",
      headers: { authorization: `Bearer ${tokenB}` },
      payload: { mediaId: mediaAId },
    });
    expect(res.statusCode).toBe(404);
  });

  it("user B cannot delete user A's media", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: `/api/media/${mediaAId}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(res.statusCode).toBe(404);
    // still exists for A
    const check = await app.inject({
      method: "GET",
      url: `/api/media/${mediaAId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(check.statusCode).toBe(200);
  });

  it("unauthenticated requests to protected routes get 401", async () => {
    // NOTE: Fastify validates the body schema before preHandler, so POSTs
    // must send a valid-shaped body for the auth check to be reached.
    const uuid = "00000000-0000-0000-0000-000000000000";
    for (const [method, url, payload] of [
      ["GET", "/api/jobs", undefined],
      ["GET", "/api/media", undefined],
      ["POST", "/api/jobs", { mediaId: uuid }],
      ["POST", "/api/media", { storageKey: "x", filename: "x", sizeBytes: 0 }],
    ] as const) {
      const res = await app.inject({ method, url, ...(payload ? { payload } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});

describe("quota enforcement", () => {
  it("active-job quota returns 429", async () => {
    const email = `quota-${suffix}@test.dev`;
    await registerUser(email, "quota-pass-1");
    const login = await loginUser(email, "quota-pass-1");
    const token = login.json<AuthBody>().accessToken;
    const auth = { authorization: `Bearer ${token}` };

    const max = app.env.QUOTA_MAX_ACTIVE_JOBS_PER_USER;
    const created: string[] = [];
    for (let i = 0; i < max; i++) {
      const key = `test/${suffix}/q${i}.bin`;
      await app.storage.putObject(key, Buffer.from(`q${i}`));
      const media = await app.inject({
        method: "POST",
        url: "/api/media",
        headers: auth,
        payload: {
          storageKey: key,
          filename: `q${i}.bin`,
          sizeBytes: 2,
        },
      });
      expect(media.statusCode).toBe(201);
      const job = await app.inject({
        method: "POST",
        url: "/api/jobs",
        headers: auth,
        payload: { mediaId: media.json().id },
      });
      expect(job.statusCode).toBe(201);
      created.push(media.json().id);
    }

    // One more media + job attempt must hit the quota.
    const key = `test/${suffix}/q-overflow.bin`;
    await app.storage.putObject(key, Buffer.from("over"));
    const media = await app.inject({
      method: "POST",
      url: "/api/media",
      headers: auth,
      payload: { storageKey: key, filename: "over.bin", sizeBytes: 4 },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/jobs",
      headers: auth,
      payload: { mediaId: media.json().id },
    });
    expect(res.statusCode).toBe(429);
    expect(res.headers["content-type"]).toContain("application/problem+json");

    // cleanup user
    await app.db.query("DELETE FROM users WHERE email = $1", [email]);
    void created;
  });
});
