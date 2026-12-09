# StreamForge — Deployment Runbook (Northflank Sandbox, $0/mo)

Two services from this repo, external Neon Postgres, MinIO addon for S3 storage.
No Docker — Northflank builds from source with its Node buildpack.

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

## 1. Northflank services

Create **two services**, both "from GitHub repo" → `Moazzam9/StreamForge-FFmpeg-Media-API`, branch `main`.

For **each** service set:

| Setting | Value |
|---|---|
| Build command | `npm ci && npm run build` |
| Node version | 20 (repo `engines: >=20`) |
| Port | `3000` (API) — worker needs no open port |
| Health check | `/health/ready` (API); none/disabled (worker) |

### Service `streamforge-api`

- **Start command:** `npm run start:api`
- **Public URL:** enabled → gives `https://<something>.code.run` (or your domain)
- This single service serves the built SPA (`apps/web/dist`) **and** the API — same origin, no CORS issues.

### Service `streamforge-worker`

- **Start command:** `npm run start:worker`
- **No public URL** needed.
- Runs `apps/api/src/worker.ts`: pg-boss consumer + FFmpeg. `RUN_WORKER_IN_API` stays unset/false.

## 2. Environment variables (set in each service's dashboard)

Generate secrets: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`

### Both services

| Var | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Neon **pooled** connection string (`...-pooler...neon.tech`, `sslmode=require`) |
| `DATABASE_URL_DIRECT` | Neon **direct** connection string (no `-pooler`; advisory locks need a real session) |
| `STORAGE_DRIVER` | `s3` |
| `S3_ENDPOINT` | MinIO internal address, e.g. `http://<minio-addon>.minio.svc:9000` (use the addon-internal URL, not public) |
| `S3_REGION` | `us-east-1` |
| `S3_BUCKET` | `streamforge` (create it once in MinIO console, or the app creates keys under it — bucket must exist) |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | MinIO service-account/root credentials |
| `S3_FORCE_PATH_STYLE` | `true` |

### `streamforge-api` only

| Var | Value |
|---|---|
| `PORT` | `3000` |
| `HOST` | `0.0.0.0` |
| `JWT_SECRET` | random 48-byte hex (see above) — **production refuses placeholders** |
| `CORS_ORIGIN` | `https://<your-api-public-url>` (same origin as the SPA; required — prod refuses localhost default) |
| `COOKIE_SECURE` | leave unset (auto-true in production) — **do not set `false`** |
| `DEMO_MODE` | `true` (for the public demo) |
| `DEMO_USER_EMAIL` | `demo@streamforge.dev` |
| `DEMO_USER_PASSWORD` | **strong unique password** — prod refuses the default `demo-streamforge` |
| `RUN_WORKER_IN_API` | `false` (worker is a separate service) |

### `streamforge-worker` only

| Var | Value |
|---|---|
| `JWT_SECRET` | same value as API (not strictly needed but harmless) |
| `TRANSCODE_CONCURRENCY` | `1` (free-tier CPU) |
| `TRANSCODE_QUEUE` | `transcode` (default — must match pg-boss queue name) |

### Optional demo-safe limits (already the `.env` defaults; set explicitly to be sure)

| Var | Demo value |
|---|---|
| `UPLOAD_MAX_BYTES` | `20971520` (20 MB) |
| `UPLOAD_MAX_DURATION_SECONDS` | `30` |
| `UPLOAD_MAX_WIDTH_PX` / `UPLOAD_MAX_HEIGHT_PX` | `1920` / `1080` |
| `QUOTA_MAX_UPLOADS_PER_DAY` | `10` |
| `MAX_CONCURRENT_JOBS` | `2` |
| `MEDIA_TTL_HOURS` | `24` |
| `RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_MAX` | defaults are fine |

The app **refuses to boot in production** on: localhost DB URLs, `STORAGE_DRIVER=local`,
localhost/default `CORS_ORIGIN`, `COOKIE_SECURE=false`, placeholder `JWT_SECRET`,
or `DEMO_MODE=true` with the default demo password. Check deploy logs if a service crash-loops.

## 3. MinIO addon

1. Add MinIO as the project's **database addon** (Northflank addon slot).
2. Create bucket `streamforge` (MinIO console → buckets, or `mc mb`).
3. Create a service account / access key scoped to that bucket; use its keys above.
4. Use the **internal** service address for `S3_ENDPOINT` — traffic stays inside Northflank's network (free, no egress).

## 4. Neon

Already external — paste the pooled + direct strings. Migrations run automatically
when `streamforge-api` boots (`runMigrations` in `buildApp`). pg-boss creates its
schema on first worker start.

## 5. Auto-deploy

Service → Settings → **Deploy on push** → branch `main`. Both services redeploy
together; the API applies migrations at boot before serving.

## 6. First deploy + seed

1. Deploy `streamforge-api` first, wait for `/health/ready` → 200.
2. Deploy `streamforge-worker`.
3. Run the seed **once** — Northflank → service → Shell/terminal (or a one-off job):
   `npm run seed -w apps/api`
   (idempotent — safe to re-run; skips existing media/jobs).
4. Open the public URL → "Sign in as demo user" → media library shows 3 playable samples.

## 7. FFmpeg CPU constraint — already enforced in code

- `PRODUCTION_PRESET = "ultrafast"`, `PRODUCTION_THREADS = 1` (`src/transcode/engine.ts`)
- Rendition ladder capped at **360p** (`MAX_RENDITION_HEIGHT`, `src/transcode/ladder.ts`)
- Do **not** raise these on the free tier — 720p will OOM on 512 MB instances.

## 8. Free-tier reality (be honest with visitors)

- Sandbox free credit is **$20/month** total across services.
- Two always-on services + Neon free tier + MinIO addon fit inside it, but
  transcode is CPU-bound: a 10 s 720p→360p clip measured **~39 s engine time on a
  dev workstation**; expect **~1–3 min on a shared vCPU**.
- To stretch credits: scale the **worker to 0 / pause it** when idle — jobs then
  queue in pg-boss and drain when the worker wakes. The API stays up for browsing
  seeded HLS. Pausing is a dashboard action; nothing in the code changes.
- `JOB_TIMEOUT_MS` (1 h) bounds runaway encodes; `MAX_CONCURRENT_JOBS=2` caps load.

## 9. Verification checklist (do these on the live URL)

- [ ] `https://<url>/health` → `{"status":"ok"}`; `/ready` → 200
- [ ] `https://<url>/` serves the SPA (login page, HTTPS padlock)
- [ ] `/docs` Swagger UI loads
- [ ] Demo sign-in works; **reload the page** → session restored (refresh cookie)
- [ ] Media library shows the 3 seeded samples; Play → hls.js quality selector
- [ ] Upload a ≤20 MB / ≤30 s clip → live SSE progress → `completed` → plays
- [ ] Cancel a running job; retry a failed one (UI buttons on job cards)
- [ ] Incognito window: unauthenticated `/api/media` → 401; another account can't
      see your jobs/media (cross-user isolation)
- [ ] Browser devtools → Network: no secrets in JS bundle; Application → only
      `sf_access`/`sf_refresh` httpOnly cookies, no tokens in localStorage
- [ ] Push a trivial commit → both services auto-deploy (watch deploy logs)

## 10. What I could NOT verify for you (needs the live deployment)

- Actual transcode wall-time on Northflank's CPU (measure once live; adjust
  visitor-facing copy if it's slower than ~2 min for 10 s)
- HTTPS redirect/cert behavior, Northflank health-check wiring, addon internal DNS
- Whether the $20 credit covers your usage pattern — check the billing page after
  a day of demo traffic
