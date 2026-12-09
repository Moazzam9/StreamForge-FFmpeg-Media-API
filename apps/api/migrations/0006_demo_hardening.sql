-- Stage 8: demo hardening — visitor media expiry + protected (seeded) rows.
ALTER TABLE media
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS protected   BOOLEAN NOT NULL DEFAULT false;

-- Cleanup sweeper scans for expired, unprotected rows.
CREATE INDEX IF NOT EXISTS media_expires_at_idx
  ON media (expires_at)
  WHERE expires_at IS NOT NULL AND NOT protected;
