import type { FastifyInstance, FastifyReply } from "fastify";
import {
  AuthResponseSchema,
  LoginRequestSchema,
  RegisterRequestSchema,
  UserSchema,
} from "@streamforge/shared";
import {
  AuthError,
  REFRESH_COOKIE,
  login,
  logout,
  refresh,
  register,
  type AuthResult,
} from "../auth/service.js";
import { ACCESS_COOKIE } from "../auth/tokens.js";
import { findUserById, rowToUser } from "../db/users.js";
import { toJsonSchema } from "../lib/json-schema.js";
import { HttpError } from "../plugins/errors.js";

const AUTH_LIMIT = { rateLimit: { max: 10, timeWindow: "1 minute" } } as const;

function setRefreshCookie(
  app: FastifyInstance,
  reply: FastifyReply,
  token: string,
  expiresAt: Date,
): void {
  reply.setCookie(REFRESH_COOKIE, token, {
    path: "/api/auth",
    httpOnly: true,
    secure: app.env.cookieSecure,
    sameSite: "lax",
    expires: expiresAt,
  });
}

function setAccessCookie(
  app: FastifyInstance,
  reply: FastifyReply,
  token: string,
  expiresInSeconds: number,
): void {
  reply.setCookie(ACCESS_COOKIE, token, {
    path: "/",
    httpOnly: true,
    secure: app.env.cookieSecure,
    sameSite: "lax",
    maxAge: expiresInSeconds,
  });
}

function clearAccessCookie(app: FastifyInstance, reply: FastifyReply): void {
  reply.clearCookie(ACCESS_COOKIE, { path: "/" });
}

function clearRefreshCookie(app: FastifyInstance, reply: FastifyReply): void {
  reply.clearCookie(REFRESH_COOKIE, { path: "/api/auth" });
}

function sendAuth(
  app: FastifyInstance,
  reply: FastifyReply,
  result: AuthResult,
  status: number,
) {
  setRefreshCookie(app, reply, result.tokens.refreshToken, result.tokens.refreshTokenExpiresAt);
  setAccessCookie(app, reply, result.tokens.accessToken, result.tokens.accessTokenExpiresIn);
  return reply.status(status).send({
    user: result.user,
    accessToken: result.tokens.accessToken,
    accessTokenExpiresIn: result.tokens.accessTokenExpiresIn,
  });
}

function mapAuthError(err: unknown): never {
  if (err instanceof AuthError) {
    const status = err.code === "email_taken" ? 409 : 401;
    const title = err.code === "email_taken" ? "Conflict" : "Unauthorized";
    throw new HttpError(status, title, err.message);
  }
  // unique-violation race on register
  if ((err as { code?: string }).code === "23505") {
    throw new HttpError(409, "Conflict", "email already registered");
  }
  throw err;
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/auth/register",
    {
      config: AUTH_LIMIT,
      schema: {
        tags: ["auth"],
        summary: "Register a new user (returns access token + refresh cookie)",
        body: toJsonSchema(RegisterRequestSchema),
        response: {
          201: toJsonSchema(AuthResponseSchema),
          400: { type: "object", additionalProperties: true },
          401: { type: "object", additionalProperties: true },
          409: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const body = RegisterRequestSchema.parse(request.body);
      try {
        const result = await register(app.env, app.db, body.email, body.password);
        return sendAuth(app, reply, result, 201);
      } catch (err) {
        mapAuthError(err);
      }
    },
  );

  app.post(
    "/api/auth/login",
    {
      config: AUTH_LIMIT,
      schema: {
        tags: ["auth"],
        summary: "Log in (returns access token + refresh cookie)",
        body: toJsonSchema(LoginRequestSchema),
        response: {
          200: toJsonSchema(AuthResponseSchema),
          400: { type: "object", additionalProperties: true },
          401: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const body = LoginRequestSchema.parse(request.body);
      try {
        const result = await login(app.env, app.db, body.email, body.password);
        return sendAuth(app, reply, result, 200);
      } catch (err) {
        mapAuthError(err);
      }
    },
  );

  app.post(
    "/api/auth/demo-login",
    {
      config: AUTH_LIMIT,
      schema: {
        tags: ["auth"],
        summary: "One-click sign-in for the seeded demo user (DEMO_MODE only)",
        response: {
          200: toJsonSchema(AuthResponseSchema),
          401: { type: "object", additionalProperties: true },
          404: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      if (!app.env.demoMode) {
        throw new HttpError(404, "Not Found", "demo login is disabled");
      }
      const email = app.env.DEMO_USER_EMAIL;
      const password = app.env.DEMO_USER_PASSWORD;
      try {
        let result: AuthResult;
        try {
          result = await login(app.env, app.db, email, password);
        } catch (err) {
          // Demo account not seeded yet — create it lazily.
          if (err instanceof AuthError && err.code === "invalid_credentials") {
            result = await register(app.env, app.db, email, password);
          } else {
            throw err;
          }
        }
        return sendAuth(app, reply, result, 200);
      } catch (err) {
        mapAuthError(err);
      }
    },
  );

  app.post(
    "/api/auth/refresh",
    {
      config: AUTH_LIMIT,
      schema: {
        tags: ["auth"],
        summary: "Rotate refresh token → new access token + new refresh cookie",
        response: {
          200: toJsonSchema(AuthResponseSchema),
          401: { type: "object", additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const raw = request.cookies[REFRESH_COOKIE];
      if (!raw) {
        throw new HttpError(401, "Unauthorized", "missing refresh token");
      }
      try {
        const result = await refresh(app.env, app.db, raw);
        return sendAuth(app, reply, result, 200);
      } catch (err) {
        clearRefreshCookie(app, reply);
        mapAuthError(err);
      }
    },
  );

  app.post(
    "/api/auth/logout",
    {
      schema: {
        tags: ["auth"],
        summary: "Revoke the current refresh token and clear the cookie",
        response: { 204: { type: "null" } },
      },
    },
    async (request, reply) => {
      await logout(app.db, request.cookies[REFRESH_COOKIE]);
      clearRefreshCookie(app, reply);
      clearAccessCookie(app, reply);
      return reply.status(204).send();
    },
  );

  app.get(
    "/api/auth/me",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["auth"],
        summary: "Current authenticated user",
        response: { 200: toJsonSchema(UserSchema), 401: { type: "object", additionalProperties: true } },
      },
    },
    async (request) => {
      const row = await findUserById(app.db, request.user!.id);
      if (!row) throw new HttpError(401, "Unauthorized", "user not found");
      return rowToUser(row);
    },
  );
}
