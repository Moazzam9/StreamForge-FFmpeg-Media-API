import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { verifyAccessToken } from "../auth/tokens.js";
import { HttpError } from "./errors.js";

export interface AuthUser {
  id: string;
  email: string;
}

declare module "fastify" {
  interface FastifyRequest {
    user: AuthUser | null;
  }
}

const BEARER = /^Bearer\s+(.+)$/i;

export function registerAuth(app: FastifyInstance): void {
  app.decorateRequest("user", null);

  app.addHook("onRequest", async (request: FastifyRequest) => {
    const header = request.headers.authorization;
    const match = header ? BEARER.exec(header) : null;
    if (!match) {
      request.user = null;
      return;
    }
    try {
      const payload = await verifyAccessToken(app.env, match[1]!);
      request.user = { id: payload.sub, email: payload.email };
    } catch {
      request.user = null;
    }
  });

  /** preHandler: requires a valid Bearer access token. */
  app.decorate("authenticate", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new HttpError(401, "Unauthorized", "missing or invalid access token");
    }
    void reply;
  });
}
