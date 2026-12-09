import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getJob } from "../db/jobs.js";
import { assertSafeKey, StorageNotFoundError } from "../storage/driver.js";
import { HttpError } from "../plugins/errors.js";

const JobIdParamsSchema = z.object({ id: z.string().uuid() });

const CONTENT_TYPES: Record<string, string> = {
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".m4s": "video/iso.segment",
  ".mp4": "video/mp4",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".vtt": "text/vtt",
};

function contentTypeFor(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  return CONTENT_TYPES[path.slice(dot).toLowerCase()] ?? "application/octet-stream";
}

interface ByteRange {
  start: number;
  end: number; // inclusive
}

/** Parse a single `bytes=` Range header. Returns null when absent/invalid. */
function parseRange(header: string | undefined, size: number): ByteRange | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    // Suffix range: last N bytes.
    const suffix = Math.min(Number(m[2]), size);
    if (suffix <= 0) return null;
    return { start: size - suffix, end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start > end || start >= size) return null;
  return { start, end };
}

/**
 * GET /api/jobs/:id/hls/* — authenticated HLS delivery.
 *
 * Owner-scoped: the job must belong to the caller. Objects are served
 * straight from the storage driver under the job's output_prefix with
 * HTTP Range support (seeking), correct media types, and cache headers —
 * playlists revalidate quickly, segments cache for an hour (VOD is
 * immutable per job). Same-origin cookie auth means hls.js needs no
 * special CORS handling; `private` keeps shared caches out.
 */
export async function hlsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/api/jobs/:id/hls/*",
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const { id } = JobIdParamsSchema.parse(request.params);
      const wildcard = (request.params as Record<string, string>)["*"] ?? "";

      const job = await getJob(app.db, request.user!.id, id);
      if (!job || !job.outputPrefix) {
        throw new HttpError(404, "Not Found", `job not found: ${id}`);
      }
      if (job.status !== "completed") {
        throw new HttpError(
          409,
          "Conflict",
          `job is not playable (status: ${job.status})`,
        );
      }

      let rel: string;
      try {
        rel = decodeURIComponent(wildcard).replace(/^\/+/, "");
      } catch {
        throw new HttpError(404, "Not Found", "invalid HLS path");
      }
      if (!rel) {
        throw new HttpError(404, "Not Found", "empty HLS path");
      }
      const key = `${job.outputPrefix}/${rel}`;
      try {
        assertSafeKey(key);
      } catch {
        throw new HttpError(404, "Not Found", "invalid HLS path");
      }

      const size = await app.storage.headObject(key);
      if (size === null) {
        throw new HttpError(404, "Not Found", `object not found: ${rel}`);
      }

      const rangeHeader = request.headers.range;
      const range =
        typeof rangeHeader === "string"
          ? parseRange(rangeHeader, size)
          : null;
      if (rangeHeader && !range) {
        // Malformed or unsatisfiable range.
        return reply
          .status(416)
          .header("content-range", `bytes */${size}`)
          .send();
      }

      const isPlaylist = rel.endsWith(".m3u8");
      reply
        .header("accept-ranges", "bytes")
        .header("content-type", contentTypeFor(rel))
        .header(
          "cache-control",
          isPlaylist ? "private, no-cache" : "private, max-age=3600",
        );

      if (range) {
        reply
          .status(206)
          .header("content-range", `bytes ${range.start}-${range.end}/${size}`)
          .header("content-length", range.end - range.start + 1);
      } else {
        reply.header("content-length", size);
      }

      try {
        const stream = await app.storage.getStream(
          key,
          range ? { start: range.start, end: range.end } : undefined,
        );
        return reply.send(stream);
      } catch (err) {
        if (err instanceof StorageNotFoundError) {
          throw new HttpError(404, "Not Found", `object not found: ${rel}`);
        }
        throw err;
      }
    },
  );
}
