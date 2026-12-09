import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { verifyAccessToken } from "./tokens.js";

/**
 * Token hardening: expired and tampered access JWTs must be rejected.
 * Signs tokens directly with jose against the app's own secret — the
 * same path the API uses — with a forged `exp` in the past.
 */

let app: FastifyInstance;
const suffix = Date.now().toString(36);
const user = { email: `tok-${suffix}@test.dev`, password: "token-pass-1" };
let userId = "";

beforeAll(async () => {
  app = await buildApp();
  const reg = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: user,
  });
  userId = reg.json().user.id;
}, 90_000);

afterAll(async () => {
  if (app) {
    await app.db.query("DELETE FROM users WHERE email = $1", [user.email]);
    await app.close();
  }
});

async function signRaw(
  env: { JWT_SECRET: string },
  opts: { expSeconds: number; wrongSecret?: boolean },
): Promise<string> {
  const secret = new TextEncoder().encode(
    opts.wrongSecret ? "a-different-secret-that-is-also-48-bytes-long!!" : env.JWT_SECRET,
  );
  return new SignJWT({ email: user.email })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer("streamforge")
    .setIssuedAt()
    .setExpirationTime(`${opts.expSeconds}s`)
    .sign(secret);
}

describe("access token security", () => {
  it("accepts a valid token", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${(await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: user,
      })).json().accessToken}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it("rejects an expired token (401) at verify and at the route", async () => {
    const expired = await signRaw(app.env, { expSeconds: -10 });
    await expect(verifyAccessToken(app.env, expired)).rejects.toThrow();
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${expired}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a token signed with the wrong secret (401)", async () => {
    const forged = await signRaw(app.env, { expSeconds: 900, wrongSecret: true });
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${forged}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a tampered payload (signature no longer matches)", async () => {
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: user,
    });
    const token = login.json().accessToken as string;
    const [h, p, s] = token.split(".");
    // Flip the subject claim to another user's id, keep the old signature.
    const forgedPayload = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(p!, "base64url").toString()),
        sub: "00000000-0000-0000-0000-000000000000",
      }),
    ).toString("base64url");
    const tampered = `${h}.${forgedPayload}.${s}`;
    const res = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${tampered}` },
    });
    expect(res.statusCode).toBe(401);
  });
});
