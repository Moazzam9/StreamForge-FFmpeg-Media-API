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
  checksum: string | null;
  video_codec: string | null;
  audio_codecs: string[] | null;
  bitrate_bps: string | number | null; // BIGINT comes back as string
  format_name: string | null;
  expires_at: Date | null;
  protected: boolean;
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
    checksum: row.checksum,
    videoCodec: row.video_codec,
    audioCodecs: row.audio_codecs,
    bitrateBps: row.bitrate_bps === null ? null : Number(row.bitrate_bps),
    formatName: row.format_name,
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    protected: row.protected,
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
  checksum?: string;
  videoCodec?: string;
  audioCodecs?: string[];
  bitrateBps?: number;
  formatName?: string;
  expiresAt?: Date;
  protected?: boolean;
}

export async function createMedia(
  pool: pg.Pool,
  userId: string,
  input: NewMedia,
): Promise<Media> {
  const { rows } = await pool.query<MediaRow>(
    `INSERT INTO media
       (user_id, storage_key, filename, content_type, size_bytes,
        duration_ms, width, height, checksum, video_codec, audio_codecs,
        bitrate_bps, format_name, expires_at, protected)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [
      userId,
      input.storageKey,
      input.filename,
      input.contentType ?? null,
      input.sizeBytes,
      input.durationMs ?? null,
      input.width ?? null,
      input.height ?? null,
      input.checksum ?? null,
      input.videoCodec ?? null,
      input.audioCodecs ? JSON.stringify(input.audioCodecs) : null,
      input.bitrateBps ?? null,
      input.formatName ?? null,
      input.expiresAt ?? null,
      input.protected ?? false,
    ],
  );
  return rowToMedia(rows[0]!);
}

export async function findMediaByChecksum(
  pool: pg.Pool,
  userId: string,
  checksum: string,
): Promise<Media | null> {
  const { rows } = await pool.query<MediaRow>(
    "SELECT * FROM media WHERE user_id = $1 AND checksum = $2",
    [userId, checksum],
  );
  return rows[0] ? rowToMedia(rows[0]) : null;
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
  offset = 0,
): Promise<Media[]> {
  const { rows } = await pool.query<MediaRow>(
    "SELECT * FROM media WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3",
    [userId, Math.min(Math.max(limit, 1), 200), Math.max(offset, 0)],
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
    `SELECT count(*)::text AS count FROM jobs
     WHERE user_id = $1
       AND status IN ('queued','probing','transcoding','packaging','failed')`,
    [userId],
  );
  return Number(rows[0]!.count);
}

/** In-flight jobs across ALL users — the global concurrency cap. */
export async function countActiveJobsGlobal(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM jobs
     WHERE status IN ('queued','probing','transcoding','packaging','failed')`,
  );
  return Number(rows[0]!.count);
}

/** Uploads created within the trailing window (daily quota). */
export async function countUserUploadsSince(
  pool: pg.Pool,
  userId: string,
  since: Date,
): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM media WHERE user_id = $1 AND created_at >= $2",
    [userId, since],
  );
  return Number(rows[0]!.count);
}

export async function findMediaByStorageKey(
  pool: pg.Pool,
  userId: string,
  storageKey: string,
): Promise<Media | null> {
  const { rows } = await pool.query<MediaRow>(
    "SELECT * FROM media WHERE user_id = $1 AND storage_key = $2",
    [userId, storageKey],
  );
  return rows[0] ? rowToMedia(rows[0]) : null;
}

export interface ExpiredMediaRow {
  id: string;
  user_id: string;
  storage_key: string;
}

/** Unprotected media past its expiry — the cleanup sweeper's work list. */
export async function listExpiredMedia(
  pool: pg.Pool,
  now: Date = new Date(),
): Promise<ExpiredMediaRow[]> {
  const { rows } = await pool.query<ExpiredMediaRow>(
    `SELECT id, user_id, storage_key FROM media
     WHERE expires_at IS NOT NULL AND expires_at <= $1 AND NOT protected`,
    [now],
  );
  return rows;
}

export async function deleteMediaById(pool: pg.Pool, id: string): Promise<boolean> {
  const { rowCount } = await pool.query("DELETE FROM media WHERE id = $1", [id]);
  return (rowCount ?? 0) > 0;
}
