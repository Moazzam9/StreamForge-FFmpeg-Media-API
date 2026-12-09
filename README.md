<div align="center">

# ⛏️ StreamForge

**Production-grade video processing — upload, transcode to adaptive HLS, stream securely.**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)](https://fastify.dev/)
[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pg-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![FFmpeg](https://img.shields.io/badge/FFmpeg-HLS-007808?logo=ffmpeg&logoColor=white)](https://ffmpeg.org/)
[![MinIO](https://img.shields.io/badge/MinIO-S3-FF6900?logo=minio&logoColor=white)](https://min.io/)

**🌐 Live demo:** [https://site--streamforge-api--8cqwt4yqpkph.code.run](https://site--streamforge-api--8cqwt4yqpkph.code.run)

</div>

---

StreamForge is a full media-processing platform: users upload a video, a background
worker transcodes it with FFmpeg into an adaptive HLS ladder, progress streams to
the browser over Server-Sent Events, and the result plays through an authenticated,
range-aware HLS endpoint. The API also serves the React single-page app, so the
whole product deploys as **two processes** (API + worker) plus Postgres and S3.

## Screenshots

| Landing | Dashboard | Player |
|---|---|---|
| ![Landing page](docs/screenshots/landing-1440.png) | ![Dashboard](docs/screenshots/dashboard-1440.png) | ![HLS player](docs/screenshots/player-1440.png) |
| ![Landing mobile](docs/screenshots/landing-375.png) | ![Dashboard mobile](docs/screenshots/dashboard-375.png) | ![Player mobile](docs/screenshots/player-375.png) |

## Live demo

- **URL:** https://site--streamforge-api--8cqwt4yqpkph.code.run
- **Sign in:** click **"Explore the Live Demo"** on the landing page (one-click,
  no password). The demo account is `demo@streamforge.dev`; its password is set
  per-deployment and is not published.
- **Demo limits** (protect the free-tier host): uploads ≤ **20 MB** and ≤ **30 s**,
  max **10 uploads/user/day**, **2** concurrent transcodes globally, visitor media
  expires after **24 h**, 360p-only output.

## Architecture

```mermaid
flowchart LR
    U([Browser]) -->|HTTPS / SPA + /api| API["streamforge-api<br/>Fastify 5 + React SPA"]
    API -->|auth, upload probe| DB[("PostgreSQL<br/>Neon")]
    API -->|multipart upload| S3[("S3 / MinIO")]
    API -->|"boss.send()"| Q[("pg-boss queue<br/>schema: pgboss")]
    Q --> W["streamforge-worker<br/>pg-boss consumer"]
    W -->|GET input| S3
    W -->|ffmpeg → HLS| T[/temp dir/]
    W -->|PUT segments + manifest| S3
    W -->|progress events| DB
    API -->|"SSE /api/jobs/:id/events"| U
    U -->|"HLS playlist + segments<br/>(cookie auth, byte ranges)"| API
    API -->|stream from S3| U
```

Two deployables share one codebase (`apps/api`): `src/index.ts` boots the HTTP
server (+ optional in-process worker via `RUN_WORKER_IN_API`), `src/worker.ts`
runs the pg-boss consumer standalone. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
for the ADRs behind these choices.

## Repository layout

```
apps/
  api/      Fastify API, worker, migrations, seed, transcode engine  (@streamforge/api)
  web/      React 18 + Vite + Tailwind 4 SPA, hls.js player          (@streamforge/web)
packages/
  shared/   Zod schemas + types shared by API and web                (@streamforge/shared)
e2e/        Playwright end-to-end specs
scripts/    security-probes.mjs, capture-live-screenshots.mjs
docs/       DEPLOYMENT · MAINTENANCE · TROUBLESHOOTING · ARCHITECTURE
design-system/streamforge/   design tokens + page specs (source of truth for UI)
postman/    Postman collection + environment
```

## Local setup

### Prerequisites (all OSes)

- **Node.js ≥ 20** — [nodejs.org](https://nodejs.org/) (20 LTS or 22)
- **PostgreSQL 14+** — local install, Docker (`docker run -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:16`), or a free Neon project
- FFmpeg is **not** required — `ffmpeg-static`/`ffprobe-static` ship prebuilt binaries
  (their install scripts must be allowed; see the note below).
- MinIO is optional locally — `STORAGE_DRIVER=local` writes to `./storage-data`.

> **npm install scripts:** the repo sets `"allowScripts": { "ffmpeg-static": true, "esbuild": true }`
> for buildpacks that gate postinstall scripts. Stock npm ignores this field and runs
> the scripts normally — no action needed on a normal dev machine.

### Windows (PowerShell)

```powershell
git clone https://github.com/Moazzam9/StreamForge-FFmpeg-Media-API.git
cd StreamForge-FFmpeg-Media-API
npm install
npm run build -w packages/shared   # one-time: API/worker import the built package
copy .env.example .env          # then edit .env (see table below)
npm run migrate                 # apply SQL migrations to your Postgres
npm run seed -w apps/api        # optional: demo user + 3 sample videos
npm run dev                     # API on :3000 + Vite dev server on :5173
```

### macOS / Linux (bash)

```bash
git clone https://github.com/Moazzam9/StreamForge-FFmpeg-Media-API.git
cd StreamForge-FFmpeg-Media-API
npm install
npm run build -w packages/shared   # one-time: API/worker import the built package
cp .env.example .env            # then edit .env (see table below)
npm run migrate
npm run seed -w apps/api        # optional
npm run dev
```

Open http://localhost:5173 — the Vite dev server proxies `/api` to the API.
For a production-like single process: `npm run build && npm run start:api`
(serves the SPA + API on `PORT`, default 3000).

### Environment variables

Full annotated list lives in [`.env.example`](.env.example). The essentials:

| Variable | Dev default | Production |
|---|---|---|
| `DATABASE_URL` | local postgres | Neon **pooled** URL |
| `DATABASE_URL_DIRECT` | local postgres | Neon **direct** (non-pooler) URL — pg-boss needs it |
| `STORAGE_DRIVER` | `local` | `s3` (required — prod refuses `local`) |
| `S3_ENDPOINT` / `S3_BUCKET` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | — | MinIO/S3 endpoint + creds |
| `JWT_SECRET` | placeholder (dev only) | random 48-byte secret — prod refuses placeholders |
| `CORS_ORIGIN` | `http://localhost:5173` | your public origin — prod refuses localhost |
| `COOKIE_SECURE` | `false` | unset/`true` (HTTPS) — prod refuses `false` |
| `DEMO_MODE` | `false` | `true` for the public demo (+ strong `DEMO_USER_PASSWORD`) |
| `RUN_WORKER_IN_API` | `false` | `false` — worker runs as its own service (`npm run start:worker`) |
| `PORT` | `4000` | `3000` on Northflank |

See [.env.example](.env.example) for every knob: rate limits, quotas, upload
caps, worker concurrency, TTL cleanup, FFmpeg path overrides.

## API quick start (curl)

```bash
BASE=http://localhost:3000

# Health
curl $BASE/health            # {"status":"ok",...}
curl $BASE/ready             # readiness incl. DB + storage

# Register / login (sets httpOnly cookies)
curl -c jar.txt -X POST $BASE/api/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"a-strong-password"}'

# Upload a video (multipart)
curl -b jar.txt -X POST $BASE/api/media/upload -F "file=@clip.mp4"

# Create a transcode job, then watch SSE progress
JOB=$(curl -b jar.txt -X POST $BASE/api/jobs \
  -H 'content-type: application/json' -d '{"mediaId":"<media-id>"}')
curl -b jar.txt -N "$BASE/api/jobs/<job-id>/events"   # progress → completed

# Play the result (HLS, cookie auth)
curl -b jar.txt "$BASE/api/jobs/<job-id>/hls/master.m3u8"
```

Interactive docs: **`/docs`** (Swagger UI). Machine-readable: **`/docs/json`**.
A ready-made [Postman collection](postman/streamforge.postman_collection.json)
is included.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API (`tsx watch`) + Vite dev server together |
| `npm run dev:api` / `npm run dev:web` | each half separately |
| `npm run worker` | standalone pg-boss worker (dev) |
| `npm run build` | builds shared → api → web |
| `npm start` / `start:api` / `start:worker` | production processes (`node dist/...`) |
| `npm run migrate` | apply SQL migrations |
| `npm run seed -w apps/api` | idempotent demo seed |
| `npm test` | full Vitest suite (135 tests) |
| `npm run test:coverage` | suite + coverage thresholds |
| `npm run lint` / `typecheck` | ESLint / `tsc --noEmit` |
| `npx playwright test` | E2E (upload → SSE → playback) |
| `node scripts/security-probes.mjs` | 25 security probes vs a running server |

## Testing

```bash
npm test                  # unit + integration (needs local Postgres per .env)
npm run test:coverage     # enforces coverage thresholds
npm run lint && npm run typecheck && npm run build
npx playwright test       # E2E against the dev servers
```

Integration tests run against a real Postgres (they create/drop their own
rows) and pg-boss test queues (`TRANSCODE_QUEUE=transcode-test`), so they are
safe to run alongside a dev worker.

## Design system

UI is built strictly on the tokens in `apps/web/src/index.css` (defined in
`design-system/streamforge/MASTER.md`): navy `#112D4E` foreground on off-white
`#F9F7F7`, blue `#3F72AF` primary, full `.dark` theme via CSS variables +
Tailwind 4 `@theme inline`. No hardcoded colors, no emojis — inline SVG icons
only. Spacing scale `--space-xs…2xl`, elevation `--shadow-sm…xl`. Theme toggle
persists to `localStorage["sf-theme"]`, defaults to `prefers-color-scheme`.

## Deployment

Production deploys to **Northflank** (two services) + **Neon** Postgres +
**MinIO** addon — $0/month tier. Full runbook:
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Documentation

- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — step-by-step deploy, every env var, rollback, fresh-fork deploy
- [docs/MAINTENANCE.md](docs/MAINTENANCE.md) — secrets rotation, backups, cleanup/quotas, updates, monitoring, cold starts, reseeding
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — symptom → cause → fix for every known failure mode
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — ADRs, job state machine, future work

## License

Private project — all rights reserved.
