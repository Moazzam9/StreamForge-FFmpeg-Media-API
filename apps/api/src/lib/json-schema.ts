import { z } from "zod";

/** Convert a Zod schema to an OpenAPI 3.0 JSON Schema for Fastify/Swagger. */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    target: "openapi-3.0",
  }) as Record<string, unknown>;
}
