import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { MediaSchema, type Media } from "@streamforge/shared";
import {
  countUserMedia,
  countUserUploadsSince,
  createMedia,
  findMediaByChecksum,
  sumUserMediaBytes,
} from "../db/media.js";
import { safeExtension, sanitizeFilename } from "../media/filename.js";
import { probeAndValidate } from "../media/probe.js";
import { toJsonSchema } from "../lib/json-schema.js";
import { HttpError } from "../plugins/errors.js";

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

export async function uploadRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/media/upload",
    {
      preHandler: [app.authenticate],
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["media"],
        summary:
          "Upload a media file (multipart). Streams to disk, probes with ffprobe, dedupes by SHA-256.",
        security: [{ bearerAuth: [] }],
        consumes: ["multipart/form-data"],
        response: {
          200: toJsonSchema(MediaSchema),
          201: toJsonSchema(MediaSchema),
          400: { type: "object", additionalProperties: true },
          401: { type: "object", additionalProperties: true },
          413: { type: "object", additionalProperties: true },
          422: { type: "object", additionalProperties: true },
          429: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const userId = request.user!.id;
      const env = app.env;

      const file = await request.file();
      if (!file) {
        throw new HttpError(400, "Bad Request", "multipart file field is required");
      }

      const filename = sanitizeFilename(file.filename);
      const ext = safeExtension(file.filename);
      const storageKey = `uploads/${userId}/${randomUUID()}${ext ? `.${ext}` : ""}`;

      // Stream the upload to a temp file — the file never enters memory.
      const workDir = await mkdtemp(join(tmpdir(), "streamforge-upload-"));
      const tmpPath = join(workDir, "input");
      try {
        await pipeline(file.file, createWriteStream(tmpPath));

        // busboy truncates at limits.fileSize and flags the stream.
        if ((file.file as { truncated?: boolean }).truncated) {
          throw new HttpError(
            413,
            "Payload Too Large",
            `file exceeds maximum size of ${env.UPLOAD_MAX_BYTES} bytes`,
          );
        }

        const { size } = await stat(tmpPath);
        if (size === 0) {
          throw new HttpError(422, "Unprocessable Entity", "uploaded file is empty");
        }
        if (size > env.UPLOAD_MAX_BYTES) {
          throw new HttpError(
            413,
            "Payload Too Large",
            `file exceeds maximum size of ${env.UPLOAD_MAX_BYTES} bytes`,
          );
        }

        const checksum = await sha256File(tmpPath);

        // Deduplication: same bytes from this user → return existing record.
        const existing = await findMediaByChecksum(app.db, userId, checksum);
        if (existing) {
          request.log.info(
            { mediaId: existing.id, checksum },
            "duplicate upload deduplicated",
          );
          return reply.status(200).send(existing);
        }

        // Quotas.
        const [count, bytes, uploadsToday] = await Promise.all([
          countUserMedia(app.db, userId),
          sumUserMediaBytes(app.db, userId),
          env.QUOTA_MAX_UPLOADS_PER_DAY > 0
            ? countUserUploadsSince(
                app.db,
                userId,
                new Date(Date.now() - 24 * 60 * 60 * 1000),
              )
            : Promise.resolve(0),
        ]);
        if (
          env.QUOTA_MAX_UPLOADS_PER_DAY > 0 &&
          uploadsToday >= env.QUOTA_MAX_UPLOADS_PER_DAY
        ) {
          throw new HttpError(
            429,
            "Too Many Requests",
            `daily upload limit reached (${env.QUOTA_MAX_UPLOADS_PER_DAY} per 24h) — try again tomorrow`,
          );
        }
        if (count >= env.QUOTA_MAX_MEDIA_PER_USER) {
          throw new HttpError(
            429,
            "Too Many Requests",
            `media quota reached (${env.QUOTA_MAX_MEDIA_PER_USER})`,
          );
        }
        if (bytes + size > env.QUOTA_MAX_MEDIA_BYTES_PER_USER) {
          throw new HttpError(
            429,
            "Too Many Requests",
            "media storage quota exceeded",
          );
        }

        // ffprobe validation — rejects corrupt/non-media/bad-codec/too-long.
        const probe = await probeAndValidate(env, tmpPath);

        await app.storage.putStream(
          storageKey,
          createReadStream(tmpPath),
          file.mimetype || "application/octet-stream",
        );

        let media: Media;
        try {
          media = await createMedia(app.db, userId, {
            storageKey,
            filename,
            ...(file.mimetype
              ? { contentType: file.mimetype.slice(0, 255) }
              : {}),
            sizeBytes: size,
            ...(probe.durationMs !== null
              ? { durationMs: probe.durationMs }
              : {}),
            ...(probe.width !== null ? { width: probe.width } : {}),
            ...(probe.height !== null ? { height: probe.height } : {}),
            checksum,
            ...(probe.videoCodec !== null
              ? { videoCodec: probe.videoCodec }
              : {}),
            audioCodecs: probe.audioCodecs,
            ...(probe.bitrateBps !== null
              ? { bitrateBps: probe.bitrateBps }
              : {}),
            ...(probe.formatName !== null
              ? { formatName: probe.formatName }
              : {}),
            // Visitor media expires; seeded/protected rows never do.
            ...(env.MEDIA_TTL_HOURS > 0
              ? {
                  expiresAt: new Date(
                    Date.now() + env.MEDIA_TTL_HOURS * 60 * 60 * 1000,
                  ),
                }
              : {}),
          });
        } catch (err) {
          if ((err as { code?: string }).code === "23505") {
            // Lost a dedupe race — another request inserted the same checksum.
            await app.storage.deleteObject(storageKey).catch(() => {});
            const dup = await findMediaByChecksum(app.db, userId, checksum);
            if (dup) return reply.status(200).send(dup);
          }
          throw err;
        }

        request.log.info(
          {
            mediaId: media.id,
            storageKey,
            userId,
            sizeBytes: size,
            videoCodec: probe.videoCodec,
            durationMs: probe.durationMs,
          },
          "media uploaded",
        );
        return reply.status(201).send(media);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  );
}
