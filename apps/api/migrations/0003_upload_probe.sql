-- Stage 3: upload probing metadata + checksum deduplication.
ALTER TABLE media
  ADD COLUMN IF NOT EXISTS checksum     CHAR(64),
  ADD COLUMN IF NOT EXISTS video_codec  TEXT,
  ADD COLUMN IF NOT EXISTS audio_codecs JSONB,
  ADD COLUMN IF NOT EXISTS bitrate_bps  BIGINT CHECK (bitrate_bps IS NULL OR bitrate_bps >= 0),
  ADD COLUMN IF NOT EXISTS format_name  TEXT;

-- One media row per (user, content) — enforces upload deduplication.
CREATE UNIQUE INDEX IF NOT EXISTS media_user_checksum_uniq
  ON media (user_id, checksum)
  WHERE checksum IS NOT NULL;
