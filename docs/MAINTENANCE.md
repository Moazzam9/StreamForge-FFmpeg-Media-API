# Maintenance Guide

Operational procedures for a running StreamForge deployment. Paths assume the
repo root; on Northflank use the service **Shell** for one-off commands.

## 1. Rotating secrets

| Secret | Where it lives | Rotation procedure |
|---|---|---|
| `JWT_SECRET` | API + worker env vars | Generate a new 48-byte hex (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`). Set on **both** services, redeploy **worker first, then API** (order doesn't strictly matter — access JWTs are short-lived `JWT_ACCESS_TTL_SECONDS=900`; refresh tokens are opaque DB rows and unaffected). All users are silently logged out once — acceptable. |
| `DATABASE_URL` / `DATABASE_URL_DIRECT` | Neon | Rotate in Neon console → update both services → redeploy. The direct URL must stay non-pooler. |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | MinIO | MinIO console → create new service account → update env on both services → redeploy → delete old key. |
| `DEMO_USER_PASSWORD` | API env | Update env + redeploy. **The stored hash does not change** — the demo user keeps the old password until reseeded (see §6). Prefer rotating by reseeding instead. |
| User passwords | DB (`users.password_hash`) | Users change their own via the app's register/login flow (there is no self-service reset — see Known Limitations). Admin reset = update the hash with the same argon2/bcrypt params in `apps/api/src/auth/passwords.ts`. |

Rule of thumb: anything in `.env.example` marked secret goes in the host's env
manager, never in the repo. `.env` is gitignored; verify with
`git check-ignore .env` after cloning.

## 2. Database backup & restore

**Neon** takes automatic backups (history retention window on free tier is
limited — point-in-time restore is a paid feature; treat exports as the real
backup):

```bash
# Export (run anywhere with the direct URL)
pg_dump "$DATABASE_URL_DIRECT" -Fc -f streamforge-$(date +%F).dump

# Restore into a fresh database
createdb streamforge_restore   # or Neon console → new branch
pg_restore -d "$RESTORE_URL" --clean --if-exists streamforge-2026-01-01.dump
```

What to expect after restore:

- `pgboss.*` tables restore too — in-flight queue state comes back with it.
  If the worker was mid-transcode during the dump, those jobs recover via the
  orphan sweep on next worker start.
- Migrations table (`schema_migrations` or equivalent — see
  `apps/api/src/db/migrate.ts`) restores, so the API won't re-run them.
- Media **rows** restore but S3 **objects** do not — storage is separate.
  Back up MinIO separately (§3) or accept that restored rows may 404 on
  playback until objects are re-uploaded.

**Local/dev Postgres:** `pg_dump`/`pg_restore` as above, or
`npm run migrate` is safe to re-run (migrations are idempotent-tracked).

## 3. Storage cleanup & quotas

Two layers already exist — understand them before adding more:

- **Application TTL sweeper** (`src/cleanup/sweeper.ts`): every
  `CLEANUP_INTERVAL_MINUTES` (default 60) deletes media rows past
  `MEDIA_TTL_HOURS` and their S3 objects, plus orphaned `sf-*` temp dirs.
  `MEDIA_TTL_HOURS=0` disables expiry; seeded (`protected`) media is never
  deleted.
- **Quotas** (`.env.example` → per-user caps): media count, active jobs,
  daily uploads, global `MAX_CONCURRENT_JOBS`. Exceeding → 429 with a friendly
  message.

Manual cleanup if storage grows unexpectedly:

```bash
# MinIO: list objects in the bucket (mc client)
mc ls --recursive local/streamforge/ | head
# Delete everything older than N days is NOT built in — use lifecycle rules:
# MinIO console → bucket → Lifecycle → expire objects under uploads/ after 7d
# (HLS outputs under outputs/ are tied to job rows; prefer the app sweeper).
```

Orphaned S3 objects (rows deleted but objects left, e.g. after a crash
mid-delete): the sweeper only removes objects for rows it deletes. A periodic
audit script comparing `media.storage_key`/`jobs.output_prefix` against bucket
listings is future work — today, check MinIO bucket size monthly on the free
tier (it counts against nothing, but keeps restores sane).

## 4. Dependency updates

```bash
npm outdated                 # see what's stale
npm audit                    # vulnerability scan (prod deps: --omit=dev)
npm audit --omit=dev --audit-level=high
```

Procedure for a dependency bump:

1. Update `package.json` (or `npm install <pkg>@<version>` — prefer versions
   published >7 days ago; avoid floating `latest`).
2. `npm install` to regenerate `package-lock.json` — **commit the lockfile**.
3. `npm run lint && npm run typecheck && npm test && npm run test:coverage`.
4. `npm run build` then boot the production artifact once:
   `npm run start:api` (check `/health/ready`) and `npm run start:worker`.
5. Deploy to a preview/staging service first if the platform supports it;
   otherwise push to `main` and watch both deploy logs.
6. ffmpeg-static/ffprobe-static bumps change the bundled binary — verify a
   real transcode after upgrading (`npm run seed` re-run or one manual upload).

Node version: `engines: >=20`; Northflank currently runs 20 — 22 also works
(two transitive deps declare `>=22` but function on 20).

## 5. Monitoring

What to watch, where:

| Signal | Where | Healthy |
|---|---|---|
| API uptime/restarts | Northflank service metrics | stable, no crash loop |
| `/health` vs `/ready` | `curl https://<url>/health` and `/ready` | both 200; `/ready` fails if DB/storage down |
| Worker heartbeat | worker logs `worker registered`, `pgboss queue state verified` | present at boot |
| Queue depth | `SELECT count(*) FROM pgboss.job WHERE state='created'` on `pgboss` schema | ~0 when idle; grows if worker paused (expected) |
| Job failures | API logs `job dead-lettered`, `pg-boss delivered jobs to worker` | rare; investigate repeats |
| Storage size | MinIO console bucket metrics | grows only with uploads (TTL sweeps cap it) |
| DB size | Neon console | small; `job_events` is the biggest table — see below |
| Error rate | Northflank logs / any HTTP 5xx | 5xx ≈ 0 |

**Log queries that matter** (Northflank log viewer or `pino` JSON):

- `"job enqueued"` / `"job re-enqueued for retry"` — API side, includes `queueJobId` (null = pg-boss send failed → see TROUBLESHOOTING)
- `"pg-boss delivered jobs to worker"` — worker received work
- `"[s3] GET s3://..."` — every storage read with bucket/key/endpoint
- `"job dead-lettered"` — terminal failure with the underlying error
- `"pgboss queue state verified"` — worker boot probe; `queueRowFound` must be `true`

**Retention:** `job_events` rows are the SSE audit trail and grow fastest.
There is no built-in pruning yet — on a busy demo, archive/delete rows older
than 30 days periodically:

```sql
DELETE FROM job_events WHERE created_at < now() - interval '30 days';
```

## 6. Cold starts & keep-warm

Northflank Sandbox services **sleep when idle** and cold-start in ~30–90 s.
The UI already handles this: the dashboard shows "API is responding slowly —
it may be waking up" and retries. For demos:

- **Keep-warm:** an external cron hitting `GET /health` every 5 min prevents
  sleep but **burns the $20 credit faster** — decide based on demo traffic.
- **Cheaper:** let it sleep; the first visitor waits ~1 min once, then it's
  warm. Seeded HLS keeps the site looking alive even while the worker sleeps.
- **Worker sleep is fine:** jobs queue durably in pg-boss; they drain when the
  worker wakes. Tell visitors "transcodes may take a few minutes while the
  worker wakes up."

## 7. Reseeding the demo

```bash
# From repo root, with prod env vars set (or via Northflank service Shell):
npm run seed -w apps/api
```

- Idempotent: existing demo user/media/jobs are detected and skipped —
  re-running is always safe and prints "already exists/completed — skipping".
- Creates `DEMO_USER_EMAIL` (default `demo@streamforge.dev`) +
  `SEED_SAMPLE_COUNT` (default 3) lavfi samples pushed through the **real**
  upload→probe→transcode pipeline.
- `protected=true` on seeded media → DELETE returns 409; the TTL sweeper never
  touches it.
- **Password caveat:** the seeder does not update an existing user's password.
  If you rotate `DEMO_USER_PASSWORD`, delete the demo user first
  (`DELETE FROM users WHERE email='demo@streamforge.dev'` — cascades to their
  media/jobs) then re-run seed, or demo-login will 409 (see TROUBLESHOOTING).

## 8. Routine checklist (monthly)

- [ ] `npm audit --omit=dev` clean; patch/minor bumps applied
- [ ] `/health` + `/ready` 200 on the live URL
- [ ] Worker logs show no repeated `dead-lettered` or `pgboss queue probe failed`
- [ ] MinIO bucket size sane; `job_events` pruned if large
- [ ] Neon storage/billing within free tier
- [ ] Northflank credit burn rate reviewed (worker pause schedule still right)
- [ ] Demo login still works end-to-end (one click → dashboard → play a sample)
