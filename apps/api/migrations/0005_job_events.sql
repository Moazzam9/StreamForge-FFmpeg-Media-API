-- Stage 6: durable per-job event log backing SSE replay + Last-Event-ID
-- resume. Workers INSERT a row and pg_notify('sf_job_events', ...) in the
-- same statement; API instances LISTEN on a direct connection and fan out.

CREATE TABLE IF NOT EXISTS job_events (
  id         BIGSERIAL PRIMARY KEY,
  job_id     UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('progress', 'status', 'error')),
  status     TEXT,
  progress   SMALLINT CHECK (progress IS NULL OR (progress >= 0 AND progress <= 100)),
  message    TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Resume query: events for one job after a given id, in order.
CREATE INDEX IF NOT EXISTS job_events_job_id_id_idx
  ON job_events (job_id, id);
