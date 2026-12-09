import { existsSync } from "node:fs";
import { resolve } from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * Serve the built SPA (apps/web/dist) from the API process so a single
 * Northflank service can host frontend + API on one origin.
 *
 * The directory is resolved from WEB_DIST_DIR or auto-detected; when no
 * build output exists (dev, tests, fresh clone) this is a no-op and API
 * 404s keep their RFC 7807 shape.
 */

/** Path prefixes that must always keep JSON/problem responses. */
const API_PREFIXES = ["/api", "/docs", "/health", "/ready"];

function isApiPath(url: string): boolean {
  const path = url.split("?")[0] ?? url;
  return API_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

function findWebDist(envDir?: string): string | null {
  const candidates = [
    envDir,
    "apps/web/dist",
    "../web/dist",
    "../../apps/web/dist",
    "web/dist",
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    const abs = resolve(c);
    if (existsSync(abs) && existsSync(resolve(abs, "index.html"))) return abs;
  }
  return null;
}

export async function registerWebStatic(app: FastifyInstance): Promise<void> {
  const root = findWebDist(app.env.WEB_DIST_DIR);
  if (!root) {
    app.log.debug("no web build found — SPA static serving disabled");
    return;
  }

  await app.register(fastifyStatic, {
    root,
    prefix: "/",
    // Hashed Vite assets are immutable; HTML must always revalidate.
    setHeaders: (res, filePath) => {
      const normalized = filePath.replace(/\\/g, "/");
      if (normalized.includes("/assets/")) {
        res.header("cache-control", "public, max-age=31536000, immutable");
      } else {
        res.header("cache-control", "no-cache");
      }
    },
  });

  // SPA fallback hook consumed by the single not-found handler in
  // plugins/errors.ts: any non-API GET that didn't match a file gets
  // index.html; API-shaped paths keep the RFC 7807 404.
  app.decorate("spaFallback", (request: FastifyRequest, reply: FastifyReply) => {
    const method = request.method.toUpperCase();
    if ((method === "GET" || method === "HEAD") && !isApiPath(request.url)) {
      return reply.sendFile("index.html");
    }
    return undefined;
  });

  app.log.info({ root }, "serving web build");
}
