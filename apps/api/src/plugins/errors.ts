import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { ProblemDetailsSchema } from "@streamforge/shared";
import type { Logger } from "./logger.js";
import { StorageNotFoundError, InvalidStorageKeyError } from "../storage/driver.js";

const PROBLEM_JSON = "application/problem+json";

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly title: string,
    public readonly detail?: string,
  ) {
    super(detail ?? title);
    this.name = "HttpError";
  }
}

function sendProblem(
  reply: FastifyReply,
  status: number,
  title: string,
  detail?: string,
): FastifyReply {
  const body = ProblemDetailsSchema.parse({
    type: `https://streamforge.dev/problems/${title.toLowerCase().replace(/\s+/g, "-")}`,
    title,
    status,
    ...(detail ? { detail } : {}),
    instance: reply.request.url,
  });
  return reply.status(status).type(PROBLEM_JSON).send(body);
}

export function registerErrorHandlers(app: FastifyInstance, logger: Logger): void {
  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    // SPA fallback (set by routes/static.ts when a web build exists):
    // non-API GETs get index.html; everything else stays problem+json.
    const spa = app.spaFallback?.(request, reply);
    if (spa !== undefined) return spa;
    return sendProblem(reply, 404, "Not Found", `Route ${request.method} ${request.url} not found`);
  });

  app.setErrorHandler(
    (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
      request.log.error({ err: error }, "request failed");

      if (error instanceof ZodError) {
        return sendProblem(reply, 400, "Validation Failed", error.issues
          .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
          .join("; "));
      }
      if (error instanceof StorageNotFoundError) {
        return sendProblem(reply, 404, "Not Found", error.message);
      }
      if (error instanceof InvalidStorageKeyError) {
        return sendProblem(reply, 400, "Invalid Storage Key", error.message);
      }
      if (error instanceof HttpError) {
        return sendProblem(reply, error.statusCode, error.title, error.detail);
      }
      if (error.validation) {
        return sendProblem(
          reply,
          400,
          "Validation Failed",
          error.message,
        );
      }
      // Multipart (busboy) limit errors → 413/400 problem+json.
      const code = (error as { code?: string }).code;
      if (
        code === "FST_REQ_FILE_TOO_LARGE" ||
        code === "FST_FILES_LIMIT" ||
        error.statusCode === 413
      ) {
        return sendProblem(
          reply,
          413,
          "Payload Too Large",
          "uploaded file exceeds the maximum allowed size",
        );
      }
      if (code === "FST_PARTS_LIMIT" || code === "FST_FIELDS_LIMIT") {
        return sendProblem(reply, 400, "Bad Request", error.message);
      }

      const status = error.statusCode ?? 500;
      if (status >= 500) {
        return sendProblem(reply, status, "Internal Server Error");
      }
      return sendProblem(reply, status, error.name || "Error", error.message);
    },
  );

  // Keep the logger referenced (used implicitly via request.log)
  void logger;
}
