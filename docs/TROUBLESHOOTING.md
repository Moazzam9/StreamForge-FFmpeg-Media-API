# Troubleshooting

Symptom → likely cause → fix. Logs are JSON (pino); search the `msg` field.
All file paths are relative to `apps/api/src/` unless noted.

## Boot failures

### "Refusing to boot in production: …"

The env guard list — every violation is printed at once. Most common:

| Message | Fix |
|---|---|
| `CORS_ORIGIN is unset or still the localhost default` | Set `CORS_ORIGIN=https://<your-public-url>` |
| `COOKIE_SECURE=false in production` | Delete the var — prod auto-enables Secure cookies |
| `STORAGE_DRIVER=local loses uploads on redeploy` | Set `STORAGE_DRIVER=s3` + all `S3_*` vars |
| `DATABASE_URL points at localhost` | Use the Neon pooled URL |
| `JWT_SECRET … placeholder/weak` | Generate 48-byte hex; must not start with `change-me`, `dev`, `demo`, etc. |
| `DEMO_MODE=true requires an explicit non-default DEMO_USER_PASSWORD` | Set a strong password **and reseed** (see below) |

### `Invalid environment configuration: DATABASE_URL_DIRECT …`

`DATABASE_URL_DIRECT` is **required** (pg-boss needs a non-pooled session).
Set the Neon **direct** URL — the one **without** `-pooler` in the hostname.

### Crash loop with no env error in logs

Check the **first** log line of the newest restart — `loadEnv` throws before
Fastify listens, so there is no HTTP error, only the boot exception. If it's a
connection error (`ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`) it's network/DNS:
verify the Neon host is reachable and MinIO uses the **internal** addon address.

## FFmpeg

### "ffmpeg not found" / spawn ENOENT

- Dev: `ffmpeg-static`/`ffprobe-static` binaries are downloaded by their
  postinstall scripts. If `npm install` was run with `--ignore-scripts`,
  reinstall: `npm rebuild ffmpeg-static ffprobe-static` (or delete
  `node_modules` + reinstall).
- Override with system binaries via `FFMPEG_PATH` / `FFPROBE_PATH`.
- Northflank: the buildpack must allow install scripts — `"allowScripts"` in
  root `package.json` covers `ffmpeg-static` + `esbuild`. If the Linux binary
  is missing in the image, check build logs for the postinstall step.

### Transcodes are very slow / time out

Expected on free-tier CPU — see DEPLOYMENT §10. Mitigations already in code:
`ultrafast` preset, `threads=1`, 360p cap. If still too slow:

- Lower input expectations: the demo caps uploads at 30 s / 20 MB.
- Raise `JOB_TIMEOUT_MS` only if jobs legitimately need >1 h (don't on demo).
- Check `TRANSCODE_CONCURRENCY` — keep `1` on small instances; two parallel
  ffmpeg runs will thrash CPU and may OOM.
- Northflank 512 MB instances: 360p ultrafast fits; **never** enable 720p.

### Job dies with "out of memory" / SIGKILL

ffmpeg was OOM-killed. Confirm the ladder is still capped
(`MAX_RENDITION_HEIGHT=360` in `transcode/ladder.ts`) and
`TRANSCODE_CONCURRENCY=1`. Reduce `UPLOAD_MAX_WIDTH_PX/HEIGHT_PX` if users
upload 4K sources — a 4K decode alone can exceed small-instance RAM even
though output is 360p.

## Jobs stuck or failed

### Job sits in `queued` forever, worker logs "worker registered" but nothing happens

Classic pg-boss mismatch — check in order:

1. **Worker boot probe:** worker logs should show
   `pgboss queue state verified` with `queueRowFound: true`. `false` → the
   `transcode` queue row doesn't exist in the DB the **worker** sees.
2. **Same database:** `DATABASE_URL_DIRECT` must be character-identical on
   API and worker (same Neon branch, direct endpoint). Two different Neon
   branches = two queues.
3. **API send:** `"job enqueued"` log must show a non-null `queueJobId`.
   Null → `boss.send()` inserted 0 rows (missing queue row on the API's DB).
   The code now throws a 500 instead of silently succeeding — if you see a
   500 on job creation, this is it.
4. **Queue name:** `TRANSCODE_QUEUE` must match on both services (default
   `transcode`).

### `boss.send()` returns null / job creation 500s

pg-boss `send()` resolves `null` when the INSERT…JOIN against
`pgboss.queue` matches nothing — i.e. the queue row is absent on the DB
being written. Fix: ensure both services ran `createBoss`/`createQueue`
against the **same** `DATABASE_URL_DIRECT` (they do at boot — verify env),
or manually `SELECT * FROM pgboss.queue;` on that DB.

### Job `dead` / "input object not found"

The worker couldn't GET the input from S3. Check worker logs for
`[s3] GET s3://<bucket>/<key> via <endpoint>`:

- Wrong `key` → compare with the media row's `storage_key`; uploads always
  land under `uploads/<userId>/…`.
- `NoSuchKey` → object truly absent (TTL sweeper deleted it — visitor media
  expires after `MEDIA_TTL_HOURS`; seeded media is protected).
- `AccessDenied`/signature errors → MinIO credentials or `S3_FORCE_PATH_STYLE`
  mismatch; endpoint must be the internal addon URL.
- Endpoint unreachable → worker can't resolve/reach MinIO; verify
  `S3_ENDPOINT` from **inside** the worker (internal DNS only resolves
  inside Northflank).

### Job `failed` then `dead` after retries

`JOB_MAX_ATTEMPTS` (default 3) exhausted. The dead-letter log carries the
real error. Transient S3/DB errors retry with backoff
(`JOB_RETRY_DELAY_SECONDS`); `PermanentJobError` (bad input, probe failure,
disallowed codec) dead-letters immediately — see `ALLOWED_VIDEO_CODECS`.

### Cancel doesn't stop ffmpeg immediately

Cancel flips the DB status; the worker polls it between ffmpeg stages.
A cancel during a single long encode finishes that stage first — by design.

### Orphaned jobs after worker crash/restart

Handled automatically: `recoverOrphanedJobs` re-queues attempts left
`probing`/`transcoding`/`packaging` by a dead worker, and
`sweepTempDirs` removes abandoned temp dirs. If jobs still look stuck,
check worker logs for `re-enqueued jobs orphaned by a worker crash`.

## SSE / realtime

### Progress bar frozen / no live updates

- SSE endpoint: `GET /api/jobs/:id/events` (also `/api/v1/jobs/:id/events`).
  Requires the `sf_access` cookie — EventSource sends cookies same-origin.
- Behind a proxy that buffers: the route sets `Cache-Control: no-cache` and
  `X-Accel-Buffering: no`. If you add another proxy (Cloudflare etc.),
  ensure **it** doesn't buffer SSE — disable buffering/gzip for
  `/api/jobs/*/events` or use a tunnel that supports streaming.
- Browser reconnects automatically with `Last-Event-ID`; the server resumes
  from `job_events`. If events still don't arrive, check `/api/jobs/:id`
  directly — the job may already be terminal (UI closes the stream on
  `completed`/`dead`/`cancelled`).

### 401 on SSE after refresh

Access token TTL is `JWT_ACCESS_TTL_SECONDS=900` (15 min). The SPA refreshes
via `/api/auth/refresh` on load; a long-idle tab may hold an expired access
cookie until reload — refresh the page.

## Auth / cookies / CORS

### Logged out on every reload

Refresh cookie (`sf_refresh`, path `/api/auth`, httpOnly) isn't being sent or
saved:

- `COOKIE_SECURE=true` over plain HTTP → browser drops it. Only set in
  production (HTTPS).
- Cross-origin frontend → cookies are third-party; that's why the SPA is
  served **same-origin** by the API in production. Don't split them onto
  different domains without reworking auth.
- `SameSite` — cookies are set for the API origin; same-origin SPA is fine.

### CORS errors in browser console

API and SPA must share an origin (they do when the API serves `dist`). If you
split them: set `CORS_ORIGIN` to the exact frontend origin (comma-separate
multiple) and `credentials: "include"` is already used — but prefer
same-origin.

### `demo-login` returns 409 "email already registered"

The demo user exists but `login()` failed first → it tried `register()` →
conflict. Cause: `DEMO_USER_PASSWORD` env ≠ the password the demo user was
seeded with. Fix: align the env var to the seeded password **or** delete the
user and reseed (`DELETE FROM users WHERE email='demo@streamforge.dev'` then
`npm run seed -w apps/api`). See MAINTENANCE §7.

### demo-login returns 404

`DEMO_MODE` is not `true` on the API — set it and redeploy.

## HLS playback

### Player shows "Playback error"

- Job not `completed` → segments don't exist yet; wait for SSE terminal.
- `master.m3u8` 404 → output prefix missing in S3; check worker logs for the
  `job completed` line with `masterKey` and verify the objects exist
  (`outputs/<jobId>/master.m3u8`).
- 401 on `.ts`/`.m3u8` → cookie expired; reload page (triggers refresh).
- hls.js handles byte-range requests; if your proxy strips `Range` headers,
  segment fetches fail — ensure ranges pass through (same-origin Northflank
  does).
- Safari uses native HLS — no hls.js; same endpoints work.

### Quality selector missing / only one quality

By design on the demo ladder: sources ≤360p produce a **single** rendition
(no upscaling, no 720p). The selector appears only when multiple renditions
exist — with the current cap that means effectively never in production.
This is intentional (CPU constraint), not a bug.

## Database / migrations

### Migration fails at boot

- Check `apps/api/migrations/` — migrations are numbered `NNNN_name.sql` and
  tracked; a partially-applied migration must be fixed manually then the
  tracking row corrected.
- Neon pooled vs direct: migrations run on `DATABASE_URL` (pooled) — DDL
  through PgBouncer works for simple statements; if a migration hangs,
  check it's not holding a lock (`pg_stat_activity` on Neon console).
- Fresh DB: just boot the API — `runMigrations` applies all files in order.

### "relation does not exist" errors

Migrations didn't run — the API runs them at boot; if boot was skipped
(build-only deploy), run `npm run migrate -w apps/api` once against the DB.

## Storage (MinIO/S3)

### Uploads succeed but transcode can't read input

API and worker may have **different `S3_*` env** — uploads land in one
bucket/endpoint, worker reads another. Both services need identical
`S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
`S3_FORCE_PATH_STYLE`. The `[s3] GET` worker log prints exactly what it used —
compare against where the upload went.

### `SignatureDoesNotMatch` / 403 from MinIO

- Clock skew on the host (presigned URLs are time-sensitive) — Northflank
  NTP is normally fine.
- `S3_FORCE_PATH_STYLE` must be `true` for MinIO (virtual-hosted style
  doesn't resolve `bucket.minio.internal`).
- Region mismatch is usually tolerated by MinIO; keep `us-east-1`.

### Local dev: uploads 500 with STORAGE_DRIVER=local

`STORAGE_LOCAL_DIR` (default `./storage-data`) must be writable; on Windows
services check the path resolves relative to the **API process cwd**
(`apps/api`), not the repo root — set an absolute path if needed.

## Demo limits (by design — not bugs)

| Error | Cause | Fix |
|---|---|---|
| 413 "file exceeds maximum size" | > `UPLOAD_MAX_BYTES` (20 MB demo) | smaller file |
| 422 duration/resolution/codec | probe rejected it | ≤30 s, ≤1080p, allowlisted codec |
| 429 "server is busy" | `MAX_CONCURRENT_JOBS` reached | wait for a slot; retry later |
| 429 quota | `QUOTA_MAX_UPLOADS_PER_DAY` etc. | wait 24 h or raise quota |
| Media disappears after ~24 h | `MEDIA_TTL_HOURS` sweeper | expected; re-upload or raise TTL |

## Still stuck?

1. Grab the exact log line (`msg` + `err`) from the failing service.
2. Note which service: API (`index.js`) vs worker (`worker.js`) — they share
   the codebase but have separate env vars and logs.
3. Check [MAINTENANCE §5](MAINTENANCE.md#5-monitoring) for the log queries
   that isolate each subsystem.
