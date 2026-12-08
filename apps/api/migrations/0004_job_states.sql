-- Stage 5: real job lifecycle states + dead-letter.
-- 'processing' is replaced by the granular probing/transcoding/packaging phases.
-- 'failed' = attempt failed, pg-boss retry pending. 'dead' = retries exhausted
-- or permanent failure (the dead-letter state). 'cancelled' = user-cancelled.

ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_status_check;
UPDATE jobs SET status = 'transcoding' WHERE status = 'processing';
ALTER TABLE jobs
  ADD CONSTRAINT jobs_status_check
  CHECK (status IN (
    'queued', 'probing', 'transcoding', 'packaging',
    'completed', 'failed', 'cancelled', 'dead'
  ));

-- Attempts can end as 'cancelled' when the user aborts mid-run.
ALTER TABLE job_attempts DROP CONSTRAINT IF EXISTS job_attempts_status_check;
ALTER TABLE job_attempts
  ADD CONSTRAINT job_attempts_status_check
  CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled'));

-- Idempotent packaging: one rendition row per (job, variant).
CREATE UNIQUE INDEX IF NOT EXISTS renditions_job_variant_uniq
  ON renditions (job_id, variant);

-- Speeds up the worker's cancel watcher and stale-job sweeps.
CREATE INDEX IF NOT EXISTS jobs_active_status_idx
  ON jobs (status) WHERE status IN ('queued','probing','transcoding','packaging','failed');
