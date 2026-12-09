# Deployment Guide

StreamForge deploys as **two processes built from one repo** plus two managed
data services:

```
                 ┌──────────────────────────────┐
   browser ─────▶│  streamforge-api (service)   │──┐
   HTTPS         │  Fastify: SPA + /api + SSE   │  │
                 └──────────────────────────────┘  │
                        │ pg-boss (queue)          │
                        ▼                          │
                 ┌──────────────────────────────┐  │
                 │  streamforge-worker (service)│  │ reads/writes
                 │  pg-boss consumer + ffmpeg   │  │
                 └──────────────────────────────┘  │
                        │                          ▼
                 ┌──────────────┐         ┌────────────────┐
                 │ Neon Postgres│         │ MinIO (addon)  │
                 │ (external)   │         │ S3-compatible  │
                 └──────────────┘         └────────────────┘
```

- **API** (`npm run start:api` → `node apps/api/dist/index.js`): serves the
  built React SPA (`apps/web/dist`), the JSON API, SSE job events, and the
  authenticated HLS endpoints — all same-origin.
- **Worker** (`npm run start:worker` → `node apps/api/dist/worker.js`): consumes
  the pg-boss `transcode` queue, runs FFmpeg, writes HLS output to S3.
- **Postgres**: application data + pg-boss job queue (schema `pgboss`).
- **S3**: original uploads and transcoded HLS segments/manifests.

The reference deployment is **Northflank Sandbox + Neon + MinIO addon**
($0/month). The same shape works on any PaaS that runs Node buildpacks or
Dockerfiles — see "Fresh fork" at the bottom.

---

## 1. GitHub

1. Push this repo to GitHub (already done: `Moazzam9/StreamForge-FFmpeg-Media-API`).
2. In Northflank: **Add service → from GitHub repo** → select the repo, branch `main`.
3. Create the service **twice** (once per process below).

## 2. Neon (PostgreSQL)

1. Create a free Neon project → copy **both** connection strings from the
   dashboard:
   - **Pooled** (`...-pooler...neon.tech`) → `DATABASE_URL`
   - **Direct** (no `-pooler`) → `DATABASE_URL_DIRECT`
2. Append `?sslmode=require` if not present.
3. pg-boss **requires** the direct URL — it uses session state
   (LISTEN/NOTIFY, advisory locks). The API uses the pooled URL for queries.
4. Migrations run automatically when the API boots (`runMigrations` in
   `buildApp`). pg-boss creates its own `pgboss` schema/tables on first start.
   No manual migration step is needed on deploy — but see §6 for first boot.

## 3. MinIO (Northflank addon)

1. Add **MinIO** as the project's database addon (it occupies the single
   addon slot — that's why Postgres is external on Neon).
2. In the MinIO console: create bucket **`streamforge`**.
3. Create a service account / access key scoped to that bucket →
   `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`.
4. `S3_ENDPOINT` = the addon's **internal** address
   (e.g. `http://<addon>.<namespace>.svc:9000`) — keeps traffic inside
   Northflank's network, no egress cost. Do **not** use the public MinIO URL.
5. `S3_FORCE_PATH_STYLE=true`, `S3_REGION=us-east-1` (MinIO ignores region but
   the SDK requires one).

## 4. Northflank services

Create **two services**, both from the same repo/branch.

| Setting | `streamforge-api` | `streamforge-worker` |
|---|---|---|
| Build command | `npm ci && npm run build` | `npm ci && npm run build` |
| Node version | 20 or 22 (`engines: >=20`) | same |
| Start command | `npm run start:api` | `npm run start:worker` |
| Port | `3000` | none (no public port) |
| Public URL | **enabled** → `https://<id>.code.run` | disabled |
| Health check | `/health/ready` | none |

Notes:

- Root `package.json` has `"start": "node apps/api/dist/index.js"`, so
  buildpacks that auto-detect a start script will boot the API even without
  the explicit start command. The worker still needs its start command set.
- `npm ci && npm run build` produces `apps/api/dist/{index,worker}.js` and
  `apps/web/dist/`. The API auto-detects `apps/web/dist` relative to the repo
  root; set `WEB_DIST_DIR` only if your layout differs.
- `optionalDependencies` pins `@rollup/rollup-linux-x64-gnu` and
  `"allowScripts"` permits `ffmpeg-static`/`esbuild` install scripts — required
  for the Linux buildpack (ffmpeg-static downloads the Linux ffmpeg binary in
  postinstall).

## 5. Environment variables

Set these in **each service's → Settings → Environment variables**.
Generate secrets with:
`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`

### Both services

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Neon **pooled** URL |
| `DATABASE_URL_DIRECT` | Neon **direct** URL — must be **identical** on both services |
| `STORAGE_DRIVER` | `s3` |
| `S3_ENDPOINT` | MinIO internal address |
| `S3_REGION` | `us-east-1` |
| `S3_BUCKET` | `streamforge` |
| `S3_ACCESS_KEY_ID` | MinIO key |
| `S3_SECRET_ACCESS_KEY` | MinIO secret |
| `S3_FORCE_PATH_STYLE` | `true` |
| `JWT_SECRET` | same random secret on both (worker doesn't verify JWTs but keep them in sync) |

### `streamforge-api` only

| Variable | Value |
|---|---|
| `PORT` | `3000` |
| `HOST` | `0.0.0.0` |
| `CORS_ORIGIN` | `https://<your-api-public-url>` (the SPA is same-origin; prod refuses the localhost default) |
| `COOKIE_SECURE` | **leave unset** — auto-`true` in production. Never set `false`. |
| `DEMO_MODE` | `true` (public demo) |
| `DEMO_USER_EMAIL` | `demo@streamforge.dev` |
| `DEMO_USER_PASSWORD` | **strong unique password** — production refuses the default `demo-streamforge` |
| `RUN_WORKER_IN_API` | `false` |

### `streamforge-worker` only

| Variable | Value |
|---|---|
| `TRANSCODE_CONCURRENCY` | `1` (free-tier CPU) |
| `TRANSCODE_QUEUE` | `transcode` (default; must match on both services) |

### Demo-safe limits (set on the API; worker reads job rows, not these)

| Variable | Demo value | Purpose |
|---|---|---|
| `UPLOAD_MAX_BYTES` | `20971520` | 20 MiB per upload |
| `UPLOAD_MAX_DURATION_SECONDS` | `30` | reject long sources at probe time |
| `UPLOAD_MAX_WIDTH_PX` / `UPLOAD_MAX_HEIGHT_PX` | `1920` / `1080` | resolution cap |
| `QUOTA_MAX_UPLOADS_PER_DAY` | `10` | per-user daily upload quota |
| `MAX_CONCURRENT_JOBS` | `2` | global in-flight transcode cap → 429 when full |
| `MEDIA_TTL_HOURS` | `24` | visitor uploads auto-deleted after 24 h |
| `QUOTA_MAX_MEDIA_PER_USER` | `100` | media rows per user |
| `QUOTA_MAX_ACTIVE_JOBS_PER_USER` | `5` | in-flight jobs per user |
| `RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_MAX` | defaults | per-IP request limits |

### Production boot guards

With `NODE_ENV=production` the API **refuses to start** if any of these hold
(check deploy logs for `Refusing to boot in production:`):

- `DATABASE_URL` contains `localhost`/`127.0.0.1`
- `STORAGE_DRIVER` is `local` or unset
- `CORS_ORIGIN` unset or `http://localhost:5173`
- `COOKIE_SECURE=false`
- `JWT_SECRET` missing, < 32 chars, or starting with `change-me`/`dev`/`test`/
  `secret`/`password`/`demo`/`example`/`your-`/`streamforge`
- `DEMO_MODE=true` with `DEMO_USER_PASSWORD` unset or `demo-streamforge`
- `DATABASE_URL_DIRECT` missing entirely (schema validation)

## 6. First deploy + seed

1. Deploy **`streamforge-api` first**. Wait for `/health/ready` → 200
   (migrations + pg-boss schema apply at boot; first boot takes ~30–60 s).
2. Deploy **`streamforge-worker`**. Check logs for
   `pgboss queue state verified` with `queueRowFound: true` and
   `worker registered`.
3. Seed once — Northflank service → **Shell** (or run locally against prod env):
   `npm run seed -w apps/api`
   Idempotent: skips existing users/media/jobs. Creates `demo@streamforge.dev`
   and 3 lavfi sample clips transcoded through the real pipeline.
4. Open the public URL → **"Explore the Live Demo"** → dashboard shows the
   seeded media and completed jobs → **Play** streams HLS.

## 7. Auto-deploy on push

Service → **Settings → Build/Deploy → deploy on push** → branch `main`.
Enable for **both** services. The API applies migrations at boot before
listening, so a push is safe: new code + new schema land together. The worker
has no open port; a failed worker deploy doesn't take the site down — jobs
just queue in pg-boss until it recovers.

## 8. Redeploy / rollback

- **Redeploy:** push to `main` (auto) or Northflank → service → **Redeploy**
  (rebuilds from the same commit).
- **Rollback:** Northflank keeps deployment history → select a previous
  deployment → **Redeploy**. Database migrations are **forward-only** —
  rolling back code across a migration that changed schema can break; check
  `apps/api/migrations/` before rolling back across one.
- **Worker-only restart:** restart just `streamforge-worker`; in-flight
  ffmpeg runs die, jobs are recovered by the startup orphan sweep
  (`recoverOrphanedJobs` re-queues stale attempts).

## 9. Deploying from a fresh fork

1. Fork the repo; in Northflank create services from **your fork**.
2. New Neon project + new MinIO addon (or reuse — but use a separate bucket).
3. Set every env var above; `JWT_SECRET` must be new.
4. Build command may need `npm ci` to respect the fork's lockfile.
5. Deploy API → worker → `npm run seed -w apps/api` → verify per
   [README verification checklist](../README.md#testing) and
   [TROUBLESHOOTING](TROUBLESHOOTING.md).

## 10. Free-tier notes (honest limits)

- Sandbox credit ≈ **$20/month** shared across services. Two always-on
  services + Neon free tier + MinIO fit, but transcode is CPU-bound:
  a 10 s 720p→360p clip measured **~39 s engine time on a dev workstation**;
  expect **~1–3 min on shared cloud vCPU**.
- To stretch credits, **pause/scale the worker to 0** when idle — jobs queue
  in pg-boss (durable in Postgres) and drain on wake. The API keeps serving
  seeded HLS.
- Hardcoded CPU guards: `PRODUCTION_PRESET="ultrafast"`,
  `PRODUCTION_THREADS=1` (`src/transcode/engine.ts`), ladder capped at 360p
  (`MAX_RENDITION_HEIGHT`, `src/transcode/ladder.ts`). Do not raise on free tier.
- `JOB_TIMEOUT_MS` (default 1 h) bounds runaway encodes;
  `MAX_CONCURRENT_JOBS=2` caps load; `TRANSCODE_CONCURRENCY=1` per worker.
