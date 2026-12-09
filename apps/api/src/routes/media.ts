import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CreateMediaRequestSchema,
  MediaSchema,
  type Media,
} from "@streamforge/shared";
import {
  countUserMedia,
  createMedia,
  deleteMedia,
  getMedia,
  listMedia,
  sumUserMediaBytes,
} from "../db/media.js";
import { toJsonSchema } from "../lib/json-schema.js";
import { HttpError } from "../plugins/errors.js";
import { assertSafeKey } from "../storage/driver.js";

const MediaIdParamsSchema = z.object({ id: z.string().uuid() });
const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export async function mediaRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/api/media",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["media"],
        summary: "List the current user's media objects",
        security: [{ bearerAuth: [] }],
        querystring: toJsonSchema(ListQuerySchema),
        response: {
          200: { type: "array", items: toJsonSchema(MediaSchema) },
          401: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const { limit, offset } = ListQuerySchema.parse(request.query);
      const userId = request.user!.id;
      const [items, total] = await Promise.all([
        listMedia(app.db, userId, limit, offset),
        countUserMedia(app.db, userId),
      ]);
      // Total count lets clients paginate without a second endpoint.
      reply.header("x-total-count", String(total));
      return items;
    },
  );

  app.post(
    "/api/media",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["media"],
        summary: "Register a media object (must already exist in storage)",
        security: [{ bearerAuth: [] }],
        body: toJsonSchema(CreateMediaRequestSchema),
        response: {
          201: toJsonSchema(MediaSchema),
          400: { type: "object", additionalProperties: true },
          401: { type: "object", additionalProperties: true },
          404: { type: "object", additionalProperties: true },
          409: { type: "object", additionalProperties: true },
          429: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const userId = request.user!.id;
      const body = CreateMediaRequestSchema.parse(request.body);

      assertSafeKey(body.storageKey);

      // Quotas: count and total bytes per user.
      const [count, bytes] = await Promise.all([
        countUserMedia(app.db, userId),
        sumUserMediaBytes(app.db, userId),
      ]);
      if (count >= app.env.QUOTA_MAX_MEDIA_PER_USER) {
        throw new HttpError(
          429,
          "Too Many Requests",
          `media quota reached (${app.env.QUOTA_MAX_MEDIA_PER_USER})`,
        );
      }
      if (bytes + body.sizeBytes > app.env.QUOTA_MAX_MEDIA_BYTES_PER_USER) {
        throw new HttpError(
          429,
          "Too Many Requests",
          "media storage quota exceeded",
        );
      }

      // The object must exist in storage.
      const size = await app.storage.headObject(body.storageKey);
      if (size === null) {
        throw new HttpError(
          404,
          "Not Found",
          `stored object not found: ${body.storageKey}`,
        );
      }

      let media: Media;
      try {
        media = await createMedia(app.db, userId, {
          storageKey: body.storageKey,
          filename: body.filename,
          ...(body.contentType !== undefined
            ? { contentType: body.contentType }
            : {}),
          sizeBytes: body.sizeBytes,
          ...(body.durationMs !== undefined
            ? { durationMs: body.durationMs }
            : {}),
          ...(body.width !== undefined ? { width: body.width } : {}),
          ...(body.height !== undefined ? { height: body.height } : {}),
        });
      } catch (err) {
        if ((err as { code?: string }).code === "23505") {
          throw new HttpError(409, "Conflict", "media already registered");
        }
        throw err;
      }

      request.log.info(
        { mediaId: media.id, storageKey: media.storageKey, userId },
        "media registered",
      );
      return reply.status(201).send(media);
    },
  );

  app.get(
    "/api/media/:id",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["media"],
        summary: "Get one of your media objects",
        security: [{ bearerAuth: [] }],
        params: toJsonSchema(MediaIdParamsSchema),
        response: {
          200: toJsonSchema(MediaSchema),
          401: { type: "object", additionalProperties: true },
          404: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request) => {
      const { id } = MediaIdParamsSchema.parse(request.params);
      const media = await getMedia(app.db, request.user!.id, id);
      if (!media) {
        throw new HttpError(404, "Not Found", `media not found: ${id}`);
      }
      return media;
    },
  );

  app.delete(
    "/api/media/:id",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["media"],
        summary: "Delete one of your media records (does not delete stored bytes)",
        security: [{ bearerAuth: [] }],
        params: toJsonSchema(MediaIdParamsSchema),
        response: {
          204: { type: "null" },
          401: { type: "object", additionalProperties: true },
          404: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const { id } = MediaIdParamsSchema.parse(request.params);
      const existing = await getMedia(app.db, request.user!.id, id);
      if (!existing) {
        throw new HttpError(404, "Not Found", `media not found: ${id}`);
      }
      if (existing.protected) {
        throw new HttpError(
          409,
          "Conflict",
          "seeded demo media cannot be deleted",
        );
      }
      const deleted = await deleteMedia(app.db, request.user!.id, id);
      if (!deleted) {
        throw new HttpError(404, "Not Found", `media not found: ${id}`);
      }
      return reply.status(204).send();
    },
  );
}
