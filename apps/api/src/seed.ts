/**
 * Idempotent demo seeder: `npm run seed -w apps/api`.
 *
 *  - Creates the demo user (email/password from env; documented local
 *    defaults). In production the default password is refused unless
 *    DEMO_MODE=true is set explicitly.
 *  - Generates SEED_SAMPLE_COUNT short clips with FFmpeg lavfi and pushes
 *    them through the REAL pipeline: storage → media row (protected) →
 *    job row → probe → transcodeAndUpload → renditions → completed.
 *  - Running it twice is a no-op: existing storage objects, media rows,
 *    and completed jobs are detected and skipped, so row counts are
 *    identical and seeded videos stay playable.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { loadEnv, type Env } from "./config/env.js";
import { createPool } from "./db/pool.js";
import { createStorageDriver } from "./storage/index.js";
import { findUserByEmail, createUser } from "./db/users.js";
import { hashPassword } from "./auth/passwords.js";
import { createMedia, findMediaByStorageKey } from "./db/media.js";
import { createJob } from "./db/jobs.js";
import {
  completeJob,
  finishAttempt,
  saveRenditions,
  setJobPhase,
  startAttempt,
} from "./db/job-runtime.js";
import { probeAndValidate, type ProbeResult } from "./media/probe.js";
import { resolveFfmpegPaths } from "./ffmpeg/paths.js";
import { transcodeAndUpload } from "./transcode/engine.js";
import { runMigrations } from "./db/migrate.js";

const execFileAsync = promisify(execFile);
const DEFAULT_DEMO_PASSWORD = "demo-streamforge";

interface Sample {
  slug: string;
  title: string;
  videoSource: string;
  durationSec: number;
}

/** Distinct lavfi sources so the seeded library looks like real content. */
const SAMPLES: Sample[] = [
  {
    slug: "sample-testcard",
    title: "Test card — calibration",
    videoSource: "testsrc2=size=640x360:rate=15",
    durationSec: 8,
  },
  {
    slug: "sample-smpte",
    title: "SMPTE color bars",
    videoSource: "smptehdbars=size=640x360:rate=15",
    durationSec: 8,
  },
  {
    slug: "sample-rgb",
    title: "RGB test pattern",
    videoSource: "rgbtestsrc=size=640x360:rate=15",
    durationSec: 8,
  },
];

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function generateSample(
  ffmpegPath: string,
  sample: Sample,
  outPath: string,
): Promise<void> {
  await execFileAsync(
    ffmpegPath,
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", sample.videoSource,
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", String(sample.durationSec),
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      outPath,
    ],
    { timeout: 120_000 },
  );
}

/** Materialize a storage object to a local temp file (for probe/engine). */
async function downloadToTemp(
  storage: ReturnType<typeof createStorageDriver>,
  key: string,
  path: string,
): Promise<void> {
  await pipeline(
    Readable.from(await storage.getStream(key)),
    createWriteStream(path),
  );
}

export interface SeedResult {
  userId: string;
  userEmail: string;
  samples: { slug: string; mediaId: string; jobId: string | null; skipped: boolean }[];
}

export async function runSeed(env: Env): Promise<SeedResult> {
  if (
    env.NODE_ENV === "production" &&
    env.DEMO_USER_PASSWORD === DEFAULT_DEMO_PASSWORD &&
    !env.demoMode
  ) {
    throw new Error(
      "Refusing to seed with the default demo password in production. " +
        "Set DEMO_USER_PASSWORD to a strong secret, or DEMO_MODE=true to " +
        "explicitly opt into the public demo.",
    );
  }
  if (env.DEMO_USER_PASSWORD === DEFAULT_DEMO_PASSWORD) {
    console.warn(
      "using the default demo password — fine for local dev, set " +
        "DEMO_USER_PASSWORD before deploying.",
    );
  }

  const pool = createPool(env);
  const storage = createStorageDriver(env);
  const { ffmpegPath, ffprobePath } = resolveFfmpegPaths(env);
  const workDir = await mkdtemp(join(tmpdir(), "sf-seed-"));

  try {
    await runMigrations(pool);

    // ── Demo user (idempotent) ────────────────────────────────────────
    let user = await findUserByEmail(pool, env.DEMO_USER_EMAIL);
    if (!user) {
      user = await createUser(
        pool,
        env.DEMO_USER_EMAIL,
        await hashPassword(env.DEMO_USER_PASSWORD),
      );
      console.log(`created demo user ${user.email}`);
    } else {
      console.log(`demo user exists: ${user.email}`);
    }

    const samples = SAMPLES.slice(0, env.SEED_SAMPLE_COUNT);
    const results: SeedResult["samples"] = [];
    for (const [i, sample] of samples.entries()) {
      const storageKey = `seed/samples/${sample.slug}.mp4`;
      const filename = `${sample.title}.mp4`;
      let inputPath: string | null = null;
      let probe: ProbeResult | null = null;
      let checksum: string | null = null;

      // ── Source object: reuse if already stored ─────────────────────
      const existingSize = await storage.headObject(storageKey);
      if (existingSize !== null) {
        console.log(
          `[${i + 1}/${samples.length}] ${filename}: source already stored`,
        );
      } else {
        inputPath = join(workDir, `${sample.slug}.mp4`);
        await generateSample(ffmpegPath, sample, inputPath);
        const { size } = await stat(inputPath);
        checksum = await sha256File(inputPath);
        await storage.putStream(storageKey, createReadStream(inputPath), "video/mp4");
        console.log(
          `[${i + 1}/${samples.length}] ${filename}: generated + uploaded (${size} B)`,
        );
      }

      // ── Media row (protected — never expires, never deletable) ──────
      let media = await findMediaByStorageKey(pool, user.id, storageKey);
      if (!media) {
        if (!inputPath) {
          inputPath = join(workDir, `${sample.slug}-probe.mp4`);
          await downloadToTemp(storage, storageKey, inputPath);
        }
        probe = await probeAndValidate(env, inputPath);
        const { size } = await stat(inputPath);
        checksum = checksum ?? (await sha256File(inputPath));
        try {
          media = await createMedia(pool, user.id, {
            storageKey,
            filename,
            contentType: "video/mp4",
            sizeBytes: size,
            ...(probe.durationMs !== null
              ? { durationMs: probe.durationMs }
              : {}),
            ...(probe.width !== null ? { width: probe.width } : {}),
            ...(probe.height !== null ? { height: probe.height } : {}),
            checksum,
            ...(probe.videoCodec !== null
              ? { videoCodec: probe.videoCodec }
              : {}),
            audioCodecs: probe.audioCodecs,
            ...(probe.bitrateBps !== null
              ? { bitrateBps: probe.bitrateBps }
              : {}),
            ...(probe.formatName !== null
              ? { formatName: probe.formatName }
              : {}),
            protected: true,
          });
          console.log(`  media row created (${media.id})`);
        } catch (err) {
          if ((err as { code?: string }).code !== "23505") throw err;
          media = await findMediaByStorageKey(pool, user.id, storageKey);
        }
      } else {
        console.log(`  media row exists (${media.id})`);
      }
      if (!media) {
        throw new Error(`failed to resolve media for ${storageKey}`);
      }

      // ── Job: reuse a completed one, otherwise run the real pipeline ──
      const { rows: jobRows } = await pool.query<{
        id: string;
        status: string;
        output_prefix: string | null;
      }>(
        `SELECT id, status, output_prefix FROM jobs
         WHERE media_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [media.id],
      );
      const latest = jobRows[0];

      if (latest?.status === "completed") {
        const master = await storage.headObject(
          `${latest.output_prefix}/master.m3u8`,
        );
        if (master !== null) {
          console.log(`  job ${latest.id} already completed — skipping`);
          results.push({
            slug: sample.slug,
            mediaId: media.id,
            jobId: latest.id,
            skipped: true,
          });
          continue;
        }
        console.log(
          `  job ${latest.id} completed but master.m3u8 missing — re-running`,
        );
      }

      let jobId: string;
      let outputPrefix: string;
      if (latest) {
        jobId = latest.id;
        outputPrefix = latest.output_prefix ?? `outputs/${jobId}`;
        // Reset a stale/non-completed seed job back to queued.
        await pool.query(
          `UPDATE jobs SET status = 'queued', progress = NULL, error = NULL
           WHERE id = $1`,
          [jobId],
        );
      } else {
        const job = await createJob(pool, user.id, media.id, storageKey);
        jobId = job.id;
        outputPrefix = job.outputPrefix ?? `outputs/${jobId}`;
      }

      // Local input for the engine.
      if (!inputPath) {
        inputPath = join(workDir, `${sample.slug}-in.mp4`);
        await downloadToTemp(storage, storageKey, inputPath);
      }
      const sourceProbe = probe ?? (await probeAndValidate(env, inputPath));

      const attempt = await startAttempt(pool, jobId, "seed");
      try {
        await setJobPhase(pool, jobId, "probing", { progress: 5 });
        await setJobPhase(pool, jobId, "transcoding", { progress: 15 });
        const result = await transcodeAndUpload({
          ffmpegPath,
          ffprobePath,
          inputPath,
          outputPrefix,
          storage,
          sourceProbe,
          timeoutMs: env.JOB_TIMEOUT_MS,
        });
        await setJobPhase(pool, jobId, "packaging", { progress: 96 });
        const codecs = [sourceProbe.videoCodec, ...sourceProbe.audioCodecs]
          .filter(Boolean)
          .join("/");
        await saveRenditions(
          pool,
          jobId,
          media.id,
          result.renditions,
          codecs || null,
        );
        await completeJob(pool, jobId);
        await finishAttempt(pool, attempt.id, "succeeded");
        console.log(
          `  job ${jobId} → completed (${result.renditions.length} rendition(s), ${Math.round(result.elapsedMs / 100) / 10}s)`,
        );
        results.push({
          slug: sample.slug,
          mediaId: media.id,
          jobId,
          skipped: false,
        });
      } catch (err) {
        await finishAttempt(
          pool,
          attempt.id,
          "failed",
          err instanceof Error ? err.message : String(err),
        );
        throw err;
      }
    }

    console.log("seed complete");
    return { userId: user.id, userEmail: user.email, samples: results };
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await pool.end();
  }
}

async function main(): Promise<void> {
  await runSeed(loadEnv());
}

// Only run the CLI when invoked directly (tsx src/seed.ts), not on import.
const invokedAs = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedAs && fileURLToPath(import.meta.url) === invokedAs) {
  main().catch((err) => {
    console.error("seed failed:", err);
    process.exit(1);
  });
}
