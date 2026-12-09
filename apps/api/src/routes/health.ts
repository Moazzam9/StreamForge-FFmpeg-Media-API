import type { FastifyInstance } from "fastify";
import { HealthResponseSchema } from "@streamforge/shared";
import { toJsonSchema } from "../lib/json-schema.js";

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/health",
    {
      schema: {
        tags: ["health"],
        summary: "Liveness probe",
        response: { 200: toJsonSchema(HealthResponseSchema) },
      },
    },
    async () => ({
      status: "ok" as const,
      uptimeSeconds: Math.floor(process.uptime()),
      version: process.env.npm_package_version ?? "0.1.0",
    }),
  );

  app.get(
    "/health/ready",
    {
      schema: {
        tags: ["health"],
        summary: "Readiness probe (checks database connectivity)",
        response: {
          200: toJsonSchema(HealthResponseSchema),
          503: { type: "object", additionalProperties: true },
        },
      },
    },
    async (_request, reply) => {
      try {
        await app.db.query("SELECT 1");
        return {
          status: "ok" as const,
          uptimeSeconds: Math.floor(process.uptime()),
          version: process.env.npm_package_version ?? "0.1.0",
        };
      } catch (err) {
        reply.status(503);
        return {
          status: "degraded" as const,
          uptimeSeconds: Math.floor(process.uptime()),
          version: process.env.npm_package_version ?? "0.1.0",
          detail: err instanceof Error ? err.message : "database unreachable",
        };
      }
    },
  );

  app.get(
    "/api/config",
    {
      schema: {
        tags: ["health"],
        summary: "Public client configuration (demo mode flag)",
        response: {
          200: {
            type: "object",
            properties: {
              demoMode: { type: "boolean" },
              demoEmail: { type: "string" },
            },
          },
        },
      },
    },
    async () => ({
      demoMode: app.env.demoMode,
      ...(app.env.demoMode ? { demoEmail: app.env.DEMO_USER_EMAIL } : {}),
    }),
  );
}
