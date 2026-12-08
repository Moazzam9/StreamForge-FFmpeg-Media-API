import type pg from "pg";
import type { Env } from "../config/env.js";
import type { User } from "@streamforge/shared";
import { hashPassword, verifyPassword } from "./passwords.js";
import {
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
} from "./tokens.js";
import {
  createRefreshToken,
  createUser,
  findRefreshTokenByHash,
  findUserByEmail,
  revokeAllUserTokens,
  revokeRefreshToken,
  rowToUser,
  type UserRow,
} from "../db/users.js";

export const REFRESH_COOKIE = "sf_refresh";

export class AuthError extends Error {
  constructor(
    public readonly code:
      | "invalid_credentials"
      | "invalid_token"
      | "token_reuse"
      | "email_taken",
    message: string,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

export interface IssuedTokens {
  accessToken: string;
  accessTokenExpiresIn: number;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
  refreshTokenId: string;
}

async function issueTokens(env: Env, pool: pg.Pool, user: UserRow): Promise<IssuedTokens> {
  const { token: accessToken, expiresIn } = await signAccessToken(env, {
    sub: user.id,
    email: user.email,
  });
  const { token: refreshToken, hash } = generateRefreshToken();
  const expiresAt = new Date(
    Date.now() + env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000,
  );
  const row = await createRefreshToken(pool, user.id, hash, expiresAt);
  return {
    accessToken,
    accessTokenExpiresIn: expiresIn,
    refreshToken,
    refreshTokenExpiresAt: expiresAt,
    refreshTokenId: row.id,
  };
}

export interface AuthResult {
  user: User;
  tokens: IssuedTokens;
}

export async function register(
  env: Env,
  pool: pg.Pool,
  email: string,
  password: string,
): Promise<AuthResult> {
  const existing = await findUserByEmail(pool, email);
  if (existing) {
    throw new AuthError("email_taken", "email already registered");
  }
  const passwordHash = await hashPassword(password);
  const user = await createUser(pool, email, passwordHash);
  const tokens = await issueTokens(env, pool, user);
  return { user: rowToUser(user), tokens };
}

// Hash of a throwaway password — keeps login timing uniform for unknown emails.
const DUMMY_HASH =
  "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

export async function login(
  env: Env,
  pool: pg.Pool,
  email: string,
  password: string,
): Promise<AuthResult> {
  const user = await findUserByEmail(pool, email);
  const hash = user?.password_hash ?? DUMMY_HASH;
  const ok = await verifyPassword(password, hash);
  if (!user || !ok) {
    throw new AuthError("invalid_credentials", "invalid email or password");
  }
  const tokens = await issueTokens(env, pool, user);
  return { user: rowToUser(user), tokens };
}

/**
 * Rotate a refresh token: revoke the presented one and issue a new pair.
 * If a revoked token is presented again (reuse/theft signal), every active
 * token for that user is revoked.
 */
export async function refresh(
  env: Env,
  pool: pg.Pool,
  rawToken: string,
): Promise<AuthResult> {
  const hash = hashRefreshToken(rawToken);
  const row = await findRefreshTokenByHash(pool, hash);

  if (!row) {
    throw new AuthError("invalid_token", "unknown refresh token");
  }
  if (row.revoked_at) {
    await revokeAllUserTokens(pool, row.user_id);
    throw new AuthError("token_reuse", "refresh token reuse detected");
  }
  if (row.expires_at.getTime() <= Date.now()) {
    throw new AuthError("invalid_token", "refresh token expired");
  }

  const { rows } = await pool.query<UserRow>(
    "SELECT * FROM users WHERE id = $1",
    [row.user_id],
  );
  const user = rows[0];
  if (!user) throw new AuthError("invalid_token", "user not found");

  const tokens = await issueTokens(env, pool, user);
  await revokeRefreshToken(pool, row.id, tokens.refreshTokenId);
  return { user: rowToUser(user), tokens };
}

export async function logout(
  pool: pg.Pool,
  rawToken: string | undefined,
): Promise<void> {
  if (!rawToken) return;
  const row = await findRefreshTokenByHash(pool, hashRefreshToken(rawToken));
  if (row && !row.revoked_at) {
    await revokeRefreshToken(pool, row.id);
  }
}
