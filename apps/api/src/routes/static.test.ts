import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";

/**
 * SPA static serving: the API hosts apps/web/dist on the same origin.
 * WEB_DIST_DIR points at a tiny fixture so the test doesn't depend on a
 * real `vite build` having run.
 */

let app: FastifyInstance;
let distDir: string;

beforeAll(async () => {
  distDir = mkdtempSync(join(tmpdir(), "sf-webdist-"));
  mkdirSync(join(distDir, "assets"));
  writeFileSync(
    join(distDir, "index.html"),
    '<!doctype html><html><body>streamforge-spa</body></html>',
  );
  writeFileSync(join(distDir, "assets", "app-abc123.js"), "console.log(1)");

  process.env.WEB_DIST_DIR = distDir;
  app = await buildApp();
}, 120_000);

afterAll(async () => {
  delete process.env.WEB_DIST_DIR;
  await app?.close();
  rmSync(distDir, { recursive: true, force: true });
});

describe("web static + SPA fallback", () => {
  it("serves index.html at /", async () => {
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("streamforge-spa");
  });

  it("serves hashed assets with immutable caching", async () => {
    const res = await app.inject({ method: "GET", url: "/assets/app-abc123.js" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("javascript");
    expect(res.headers["cache-control"]).toContain("immutable");
  });

  it("falls back to index.html for unknown non-API GET paths", async () => {
    const res = await app.inject({ method: "GET", url: "/some/deep/route" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("streamforge-spa");
  });

  it("keeps problem+json 404s under /api", async () => {
    const res = await app.inject({ method: "GET", url: "/api/does-not-exist" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toContain("application/problem+json");
  });

  it("keeps JSON 404s for /health and /docs paths", async () => {
    for (const url of ["/health/nope", "/docs/nope"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(404);
      expect(res.headers["content-type"], url).toContain(
        "application/problem+json",
      );
    }
  });

  it("does not shadow API routes", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("ok");
  });
});
