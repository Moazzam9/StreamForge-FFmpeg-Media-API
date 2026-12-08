import type pg from "pg";
import { MediaSchema, type Media } from "@streamforge/shared";

interface MediaRow {
  id: string;
  storage_key: string;
  filename: string;
  content_type: string | null;
  size_bytes: string | number; // BIGINT comes back as string
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  created_at: Date;
}

function rowToMedia(row: MediaRow): Media {
  return MediaSchema.parse({
    id: row.id,
    storageKey: row.storage_key,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    durationMs: row.duration_ms,
    width: row.width,
    height: row.height,
    createdAt: row.created_at.toISOString(),
  });
}

export interface NewMedia {
  storageKey: string;
  filename: string;
  contentType?: string;
  sizeBytes: number;
  durationMs?: number;
  width?: number;
  height?: number;
}

export async function createMedia(
  pool: pg.Pool,
  userId: string,
  input: NewMedia,
): Promise<Media> {
  const { rows } = await pool.query<MediaRow>(
    `INSERT INTO media (user_id, storage_key, filename, content_type, size_bytes, duration_ms, width, height)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [
      userId,
      input.storageKey,
      input.filename,
      input.contentType ?? null,
      input.sizeBytes,
      input.durationMs ?? null,
      input.width ?? null,
      input.height ?? null,
    ],
  );
  return rowToMedia(rows[0]!);
}

export async function getMedia(
  pool: pg.Pool,
  userId: string,
  id: string,
): Promise<Media | null> {
  const { rows } = await pool.query<MediaRow>(
    "SELECT * FROM media WHERE id = $1 AND user_id = $2",
    [id, userId],
  );
  return rows[0] ? rowToMedia(rows[0]) : null;
}

export async function listMedia(
  pool: pg.Pool,
  userId: string,
  limit = 50,
): Promise<Media[]> {
  const { rows } = await pool.query<MediaRow>(
    "SELECT * FROM media WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2",
    [userId, Math.min(Math.max(limit, 1), 200)],
  );
  return rows.map(rowToMedia);
}

export async function deleteMedia(
  pool: pg.Pool,
  userId: string,
  id: string,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    "DELETE FROM media WHERE id = $1 AND user_id = $2",
    [id, userId],
  );
  return (rowCount ?? 0) > 0;
}

export async function countUserMedia(pool: pg.Pool, userId: string): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM media WHERE user_id = $1",
    [userId],
  );
  return Number(rows[0]!.count);
}

export async function sumUserMediaBytes(pool: pg.Pool, userId: string): Promise<number> {
  const { rows } = await pool.query<{ total: string | null }>(
    "SELECT COALESCE(SUM(size_bytes),0)::text AS total FROM media WHERE user_id = $1",
    [userId],
  );
  return Number(rows[0]!.total);
}

export async function countActiveJobs(pool: pg.Pool, userId: string): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM jobs WHERE user_id = $1 AND status IN ('queued','processing')",
    [userId],
  );
  return Number(rows[0]!.count);
}
