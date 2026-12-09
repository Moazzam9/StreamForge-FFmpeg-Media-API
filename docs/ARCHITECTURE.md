# Architecture

StreamForge is a TypeScript monorepo: one Fastify API that also serves the
React SPA, one pg-boss worker process, Postgres for state + queue, and S3 for
bytes. This document records *why* — the ADRs — plus the job lifecycle and
what's deliberately not built yet.

## Components

| Piece | Location | Role |
|---|---|---|
| API + SPA | `apps/api/src/index.ts`, `app.ts`, `routes/` | HTTP: auth, uploads, jobs, SSE, HLS, static SPA |
| Worker | `apps/api/src/worker.ts`, `worker/index.ts` | pg-boss consumer → probe → ffmpeg → upload HLS |
| Transcode engine | `apps/api/src/transcode/` | ladder selection, ffmpeg args, progress parsing |
| Queue | `apps/api/src/queue/` | pg-boss wrapper (`boss.ts`), send helpers (`queues.ts`) |
| State | `apps/api/src/db/` + `migrations/` | users, media, jobs, job_events, refresh tokens |
| Storage | `apps/api/src/storage/` | `local` (dev) / `s3` driver (MinIO, S3, R2….) |
| Events | `apps/api/src/events/` + `routes/events.ts` | in-process bus → SSE fan-out per job |
| Cleanup | `apps/api/src/cleanup/sweeper.ts` | TTL expiry + orphan temp sweep |
| Shared | `packages/shared` | Zod schemas, types, job status enums |
| Web | `apps/web` | React 18 + Vite + Tailwind 4, hls.js |

## ADRs

### ADR-1: pg-boss (Postgres-backed queue) instead of Redis/BullMQ

**Decision:** durable jobs live in `pgboss.job` inside the same Neon Postgres.

**Why:** the deployment target is $0/month — Neon free tier already exists, so
the queue costs nothing extra and needs no second datastore to provision,
monitor, or secure. pg-boss gives at-least-once delivery, retries with
backoff, dead-lettering, and `FOR UPDATE SKIP LOCKED` fetch semantics out of
the box. The trade-off is throughput ceiling (~hundreds of jobs/sec is far
beyond this app's needs) and the operational quirks documented in
TROUBLESHOOTING (queue-row join, direct-URL requirement).

**Consequences:** `DATABASE_URL_DIRECT` must be a real (non-pooled) Postgres
session for LISTEN/NOTIFY + advisory locks; pg-boss owns the `pgboss` schema.

### ADR-2: SSE instead of WebSockets for progress

**Decision:** job progress streams over `GET /api/jobs/:id/events`
(Server-Sent Events), persisted to `job_events` for replay.

**Why:** progress is server→client only — SSE is one-directional by design,
auto-reconnects with `Last-Event-ID`, works through almost every proxy, and
needs no upgrade handshake. Events are also **written to Postgres**, so a
reconnecting or reloading client resumes exactly where it left off —
WebSockets would lose that unless we rebuilt replay anyway. hls.js and
EventSource are both native-ish browser APIs; zero extra client deps.

**Consequences:** requires `X-Accel-Buffering: no` / no-buffering proxies
(TROUBLESHOOTING covers this); not suitable for client→server chat (not needed).

### ADR-3: API and worker as separate processes (same codebase)

**Decision:** `src/index.ts` (HTTP) and `src/worker.ts` (consumer) are two
entrypoints over shared modules; `RUN_WORKER_IN_API=true` can colocate them.

**Why:** transcoding is CPU-bound and long-running; coupling it to the HTTP
event loop would let one big job starve API requests. Separation lets each
scale/restart independently — pause the worker to save credits while the API
keeps serving. Colocation remains a first-class option for small self-hosted
deploys (single process, same guarantees, shared pool/boss).

**Consequences:** two services to configure in production; env vars must be
kept in sync (`DATABASE_URL_DIRECT`, `S3_*`, `JWT_SECRET`, `TRANSCODE_QUEUE`).

### ADR-4: HLS (adaptive bitrate) output

**Decision:** every transcode produces `master.m3u8` + rendition playlists +
`.ts` segments in S3, served through an authenticated, byte-range-aware route.

**Why:** HLS is the only adaptive-streaming format with universal browser
support (native on Safari, hls.js elsewhere) and CDN/proxy-friendly
segmentation. The "ladder" is deliberately capped at **360p, single
rendition** — see ADR-6. Segments are immutable per job → long-cache headers;
the manifest is `no-cache`.

**Consequences:** playback requires cookie-authenticated HLS endpoints
(same-origin solves CORS); a quality selector only appears if multiple
renditions exist — with the current cap, effectively never (intentional).

### ADR-5: Same-origin deployment (API serves the SPA)

**Decision:** production serves `apps/web/dist` from the Fastify process
(`routes/static.ts`); there is no separate web service or CDN in front.

**Why:** auth is httpOnly cookies — same-origin makes them first-party, avoids
CORS entirely, and removes a whole class of cookie/`SameSite` bugs. One public
URL, one TLS cert, one health check. Static assets are content-hashed →
immutable caching; HTML is `no-cache`.

**Consequences:** API and frontend deploy together (they're one repo anyway);
API-shaped 404s stay RFC-7807 JSON while unknown paths fall back to `index.html`.

### ADR-6: ffmpeg-static + hardcoded low-CPU presets

**Decision:** bundle FFmpeg via `ffmpeg-static`/`ffprobe-static` (no system
dependency, works on buildpacks without apt), and pin production encodes to
`-preset ultrafast -threads 1` with output capped at 360p.

**Why:** the demo runs on free-tier containers (~0.5 vCPU / 512 MB). System
FFmpeg would need a custom build image (defeats "no Docker"); `ultrafast` +
single thread + 360p is the only configuration measured to complete reliably
without OOM. `FFMPEG_PATH`/`FFPROBE_PATH` env overrides exist for serious
deployments.

**Consequences:** slower-than-ideal encodes (a 10 s clip ≈ 40 s on a dev box,
minutes on shared vCPU) — acceptable for a demo; quality selector effectively
single-rendition.

### ADR-7: httpOnly cookie auth + rotating refresh tokens

**Decision:** access JWT (15 min) in `sf_access` cookie, refresh token (30 d)
in `sf_refresh` cookie scoped to `/api/auth`, rotation on every refresh,
server-side revocation.

**Why:** no tokens in `localStorage` → nothing for XSS to steal; refresh
rotation limits replay windows; DB-backed revocation enables real logout.

**Consequences:** requires HTTPS in production (`COOKIE_SECURE` guard);
long-idle tabs need a reload to refresh the access cookie.

## Job lifecycle

```
                ┌──────────┐   worker picks up   ┌───────────┐
 POST /api/jobs │  queued  │ ──────────────────▶ │ probing   │
 (pg-boss send) └──────────┘                      └─────┬─────┘
      ▲                                                  │ probe OK
      │ retry                                    ┌───────▼───────┐
      │                                     ┌────┤ transcoding   │
      │                                     │    └───────┬───────┘
      │                                     │            │ segments done
      │                                     │    ┌───────▼───────┐
      │                                     │    │ packaging     │
      │                                     │    └───────┬───────┘
      │                                     │            │ manifest+PUT ok
      │                                     │    ┌───────▼───────┐
      └──────────── retry ◀─────────────────┤    │ completed     │ (terminal)
                                           │    └───────────────┘
              permanent error or           │    ┌───────────────┐
              attempts exhausted ──────────┴───▶│ dead          │ (terminal)
              user cancel (any in-flight) ─────▶│ cancelled     │ (terminal)
              transient error, attempts left ──▶│ failed        │ (retry-pending;
                                                   still cancellable)
```

- **In-flight** (occupy quota + global cap): `queued, probing, transcoding, packaging`
- **Cancellable:** in-flight + `failed` (retry-pending)
- **Retryable via UI:** `failed, dead, cancelled`
- **Terminal:** `completed, dead, cancelled` — worker handlers are
  idempotent and never touch terminal rows
- Transient failure → `failed` + pg-boss retry (exponential backoff,
  `JOB_MAX_ATTEMPTS`); permanent failure (`PermanentJobError` — bad probe,
  disallowed codec, missing input) → straight to `dead`
- Progress at every stage is written to `job_events` → SSE replay

## Data flow

1. `POST /api/media/upload` — multipart → probe (ffprobe: duration,
   resolution, codec allowlist) → object stored at `uploads/<userId>/<file>`
   → `media` row.
2. `POST /api/jobs {mediaId}` — quota + global-cap checks → `jobs` row
   (`queued`) → `boss.send("transcode", {jobId})`.
3. Worker fetches job, streams input from S3 to a temp dir, runs ffmpeg
   (progress parsed from `-progress` output → `job_events`), uploads
   `outputs/<jobId>/{master.m3u8,*.m3u8,*.ts}`.
4. `GET /api/jobs/:id/events` — SSE tail of `job_events`.
5. `GET /api/jobs/:id/hls/*` — authenticated, range-aware proxy/stream from
   S3 → hls.js/native player.

## Security posture (summary — probes in `scripts/security-probes.mjs`)

- All API routes except `/health`, `/ready`, `/api/config`, `/docs`, auth
  endpoints require the access cookie; ownership checks return 404 (not 403)
  for cross-user objects.
- Uploads: size/duration/resolution caps, codec allowlist, server-generated
  storage keys (no client-controlled paths → no traversal), hostile
  filenames sanitized.
- HLS wildcard route validates job ownership + rejects `..` (plain & encoded).
- Rate limits per-IP on auth + API; security headers via Fastify defaults;
  RFC-7807 errors; no secrets in the frontend bundle (cookie-only auth).
- Production refuses to boot on weak/default secrets or unsafe config.

## Known limitations

- Single 360p rendition — no adaptive quality switching in production
  (deliberate; see ADR-6).
- No self-service password reset / email verification.
- No horizontal worker scaling story beyond `TRANSCODE_CONCURRENCY` per
  process (pg-boss supports it; untested at scale).
- `job_events` grows unbounded — prune manually (MAINTENANCE §5).
- No S3 lifecycle reconciliation for orphaned objects (sweeper only handles
  rows it deletes).
- Transcode wall-time on free-tier CPU is minutes for short clips — set
  visitor expectations (landing copy, demo banner).

## Future work

- **Adaptive ladder behind a flag:** env-gated 480p/720p renditions for
  deployments with real CPU (`TRANSCODE_MAX_HEIGHT`, per-plan ladders).
- **Multipart/resumable uploads** for files above the 20 MB demo cap
  (S3 multipart; `UPLOAD_MAX_BYTES` already allows 2 GiB server-side).
- **Webhooks/callbacks** on job completion (pg-boss `send` already carries
  the payload; add an HTTP fan-out worker).
- **Prometheus metrics endpoint** (`/metrics`) — jobs/hour, queue depth,
  ffmpeg seconds, SSE connections.
- **Object-store reconciliation job** — scheduled audit of S3 keys vs DB rows.
- **Password reset via email** + email verification (needs an SMTP provider).
- **Per-job priority queues** (pg-boss supports priority natively).
- **Hardware accel** — NVENC/VAAPI probe-and-use in `transcode/engine.ts`
  for GPU-enabled hosts.
- **Chapter/thumbnail generation** — ffmpeg already produces the segments;
  add a poster-frame still per job for the library grid.
