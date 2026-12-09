import { SignJWT, jwtVerify } from "jose";
import { createHash, randomBytes } from "node:crypto";
import type { Env } from "../config/env.js";

export interface AccessTokenPayload {
  sub: string;
  email: string;
}

/** httpOnly cookie carrying the short-lived access JWT — lets browser
 *  EventSource authenticate SSE streams (no Authorization header support). */
export const ACCESS_COOKIE = "sf_access";

function secret(env: Env): Uint8Array {
  return new TextEncoder().encode(env.JWT_SECRET);
}

export async function signAccessToken(
  env: Env,
  payload: AccessTokenPayload,
): Promise<{ token: string; expiresIn: number }> {
  const token = await new SignJWT({ email: payload.email })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.sub)
    .setIssuer("streamforge")
    .setIssuedAt()
    .setExpirationTime(`${env.JWT_ACCESS_TTL_SECONDS}s`)
    .sign(secret(env));
  return { token, expiresIn: env.JWT_ACCESS_TTL_SECONDS };
}

export async function verifyAccessToken(
  env: Env,
  token: string,
): Promise<AccessTokenPayload> {
  const { payload } = await jwtVerify(token, secret(env), {
    issuer: "streamforge",
  });
  if (typeof payload.sub !== "string" || typeof payload.email !== "string") {
    throw new Error("malformed token payload");
  }
  return { sub: payload.sub, email: payload.email };
}

/** Opaque refresh token — only its SHA-256 hash is ever stored. */
export function generateRefreshToken(): { token: string; hash: string } {
  const token = randomBytes(48).toString("base64url");
  return { token, hash: hashRefreshToken(token) };
}

export function hashRefreshToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
