import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "../config/env.js";
import { createPool } from "../db/pool.js";
import { createStorageDriver } from "../storage/index.js";
import { runSeed } from "../seed.js";

/**
 * Seed idempotency: two runs produce identical row counts and the seeded
 * videos are playable (master.m3u8 + variant playlist in storage).
 * Uses SEED_SAMPLE_COUNT=1 and an isolated STORAGE_LOCAL_DIR.
 */

let pool: ReturnType<typeof createPool>;
let storageDir: string;
let env: ReturnType<typeof loadEnv>;
let demoEmail: string;
let userId: string;

beforeAll(async () => {
  storageDir = await mkdtemp(join(tmpdir(), "sf-seed-test-"));
  process.env.STORAGE_LOCAL_DIR = storageDir;
  process.env.SEED_SAMPLE_COUNT = "1";
  // Unique demo identity so counts are isolated from any real seed data.
  process.env.DEMO_USER_EMAIL = `seed-${Date.now().toString(36)}@test.dev`;
  delete process.env.DEMO_MODE; // seed must not require demo mode in test env
  env = loadEnv();
  pool = createPool(env);
  demoEmail = env.DEMO_USER_EMAIL;
}, 60_000);

afterAll(async () => {
  if (pool) {
    await pool.query("DELETE FROM users WHERE email = $1", [demoEmail]);
    await pool.end();
  }
  delete process.env.STORAGE_LOCAL_DIR;
  delete process.env.SEED_SAMPLE_COUNT;
  delete process.env.DEMO_USER_EMAIL;
  await rm(storageDir, { recursive: true, force: true });
});

async function counts() {
  const media = await pool.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM media m JOIN users u ON u.id = m.user_id WHERE u.email = $1`,
    [demoEmail],
  );
  const jobs = await pool.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM jobs j JOIN users u ON u.id = j.user_id WHERE u.email = $1`,
    [demoEmail],
  );
  const renditions = await pool.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM renditions r
     JOIN jobs j ON j.id = r.job_id JOIN users u ON u.id = j.user_id
     WHERE u.email = $1`,
    [demoEmail],
  );
  return {
    media: Number(media.rows[0]!.c),
    jobs: Number(jobs.rows[0]!.c),
    renditions: Number(renditions.rows[0]!.c),
  };
}

describe("runSeed", () => {
  it("seeds demo user + playable HLS, and is idempotent on re-run", async () => {
    const first = await runSeed(env);
    expect(first.samples).toHaveLength(1);
    expect(first.samples[0]!.skipped).toBe(false);

    const { rows: urows } = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE email = $1",
      [demoEmail],
    );
    userId = urows[0]!.id;

    // Media is protected.
    const { rows: mrows } = await pool.query<{
      protected: boolean;
      expires_at: Date | null;
    }>(
      "SELECT protected, expires_at FROM media WHERE user_id = $1",
      [userId],
    );
    expect(mrows).toHaveLength(1);
    expect(mrows[0]!.protected).toBe(true);
    expect(mrows[0]!.expires_at).toBeNull();

    // Job completed through the real pipeline.
    const { rows: jrows } = await pool.query<{
      id: string;
      status: string;
      output_prefix: string;
    }>(
      "SELECT id, status, output_prefix FROM jobs WHERE user_id = $1",
      [userId],
    );
    expect(jrows).toHaveLength(1);
    expect(jrows[0]!.status).toBe("completed");

    // Playable: master playlist + at least one variant playlist exist.
    const storage = createStorageDriver(env);
    const master = await storage.getObject(
      `${jrows[0]!.output_prefix}/master.m3u8`,
    );
    expect(master.toString()).toContain("#EXT-X-STREAM-INF");
    const { rows: rrows } = await pool.query<{ playlist_key: string }>(
      "SELECT playlist_key FROM renditions WHERE job_id = $1",
      [jrows[0]!.id],
    );
    expect(rrows.length).toBeGreaterThanOrEqual(1);
    const variant = await storage.getObject(rrows[0]!.playlist_key);
    expect(variant.toString()).toContain("#EXT-X-ENDLIST");

    const before = await counts();
    expect(before).toEqual({ media: 1, jobs: 1, renditions: rrows.length });

    // Second run: everything detected as existing → identical counts.
    const second = await runSeed(env);
    expect(second.samples[0]!.skipped).toBe(true);
    expect(second.samples[0]!.jobId).toBe(jrows[0]!.id);
    expect(await counts()).toEqual(before);
  }, 300_000);
});
