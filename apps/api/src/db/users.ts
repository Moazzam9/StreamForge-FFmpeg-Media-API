import type pg from "pg";
import type { User } from "@streamforge/shared";

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  created_at: Date;
}

export interface RefreshTokenRow {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
  revoked_at: Date | null;
  replaced_by: string | null;
}

export function rowToUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    createdAt: row.created_at.toISOString(),
  };
}

export async function createUser(
  pool: pg.Pool,
  email: string,
  passwordHash: string,
): Promise<UserRow> {
  const { rows } = await pool.query<UserRow>(
    `INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING *`,
    [email.toLowerCase(), passwordHash],
  );
  return rows[0]!;
}

export async function findUserByEmail(
  pool: pg.Pool,
  email: string,
): Promise<UserRow | null> {
  const { rows } = await pool.query<UserRow>(
    "SELECT * FROM users WHERE email = $1",
    [email.toLowerCase()],
  );
  return rows[0] ?? null;
}

export async function findUserById(
  pool: pg.Pool,
  id: string,
): Promise<UserRow | null> {
  const { rows } = await pool.query<UserRow>(
    "SELECT * FROM users WHERE id = $1",
    [id],
  );
  return rows[0] ?? null;
}

export async function createRefreshToken(
  pool: pg.Pool,
  userId: string,
  tokenHash: string,
  expiresAt: Date,
): Promise<RefreshTokenRow> {
  const { rows } = await pool.query<RefreshTokenRow>(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, $3) RETURNING *`,
    [userId, tokenHash, expiresAt],
  );
  return rows[0]!;
}

export async function findRefreshTokenByHash(
  pool: pg.Pool,
  tokenHash: string,
): Promise<RefreshTokenRow | null> {
  const { rows } = await pool.query<RefreshTokenRow>(
    "SELECT * FROM refresh_tokens WHERE token_hash = $1",
    [tokenHash],
  );
  return rows[0] ?? null;
}

export async function revokeRefreshToken(
  pool: pg.Pool,
  id: string,
  replacedBy?: string,
): Promise<void> {
  await pool.query(
    `UPDATE refresh_tokens
        SET revoked_at = now(), replaced_by = COALESCE($2, replaced_by)
      WHERE id = $1 AND revoked_at IS NULL`,
    [id, replacedBy ?? null],
  );
}

/** Revoke every active refresh token for a user (logout-all / reuse detection). */
export async function revokeAllUserTokens(pool: pg.Pool, userId: string): Promise<void> {
  await pool.query(
    "UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
    [userId],
  );
}
