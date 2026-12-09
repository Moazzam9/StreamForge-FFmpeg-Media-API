import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "../config/env.js";
import { createPool } from "../db/pool.js";
import { createMedia, getMedia } from "../db/media.js";
import { createUser } from "../db/users.js";
import { hashPassword } from "../auth/passwords.js";
import { LocalDriver } from "../storage/local.js";
import { createLogger } from "../plugins/logger.js";
import { runCleanup } from "./sweeper.js";

/**
 * Cleanup sweeper: expired visitor media (row + storage object) is
 * removed, protected rows survive, orphaned temp dirs are swept.
 * Real Neon DB + real filesystem; storage driver is an isolated tmp dir.
 */

let pool: ReturnType<typeof createPool>;
let storageDir: string;
let storage: LocalDriver;
let env: ReturnType<typeof loadEnv>;
let userId: string;
const email = `cleanup-${Date.now().toString(36)}@test.dev`;

beforeAll(async () => {
  env = loadEnv();
  pool = createPool(env);
  storageDir = await mkdtemp(join(tmpdir(), "sf-cleanup-storage-"));
  storage = new LocalDriver({ rootDir: storageDir });
  const user = await createUser(pool, email, await hashPassword("cleanup-pass-1"));
  userId = user.id;
}, 60_000);

afterAll(async () => {
  if (pool) {
    await pool.query("DELETE FROM users WHERE email = $1", [email]);
    await pool.end();
  }
  await rm(storageDir, { recursive: true, force: true });
});

describe("runCleanup", () => {
  it("deletes expired media + objects, keeps protected rows, sweeps temp dirs", async () => {
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 60_000);

    // Expired visitor media — should be deleted (row AND object).
    const expired = await createMedia(pool, userId, {
      storageKey: `uploads/expired-${Date.now()}.mp4`,
      filename: "expired.mp4",
      sizeBytes: 4,
      expiresAt: past,
    });
    await storage.putObject(expired.storageKey, Buffer.from("dead"));

    // Protected + expired — must survive (seeded rows are protected).
    const protectedMedia = await createMedia(pool, userId, {
      storageKey: `seed/samples/keep-${Date.now()}.mp4`,
      filename: "keep.mp4",
      sizeBytes: 4,
      expiresAt: past,
      protected: true,
    });
    await storage.putObject(protectedMedia.storageKey, Buffer.from("keep"));

    // Unexpired media — must survive.
    const fresh = await createMedia(pool, userId, {
      storageKey: `uploads/fresh-${Date.now()}.mp4`,
      filename: "fresh.mp4",
      sizeBytes: 4,
      expiresAt: future,
    });
    await storage.putObject(fresh.storageKey, Buffer.from("live"));

    // Orphaned temp dir, aged beyond the sweep cutoff.
    const tmp = tmpdir();
    const orphan = join(tmp, `sf-transcode-cleanup-${Date.now()}`);
    await mkdir(orphan, { recursive: true });
    await writeFile(join(orphan, "leftover.ts"), "x");
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000); // 3h ago
    await utimes(orphan, old, old);
    // A fresh temp dir must NOT be swept.
    const freshTmp = join(tmp, `sf-transcode-fresh-${Date.now()}`);
    await mkdir(freshTmp, { recursive: true });

    const logger = createLogger(env);
    const result = await runCleanup({ pool, storage, env, logger });

    expect(result.expiredMedia).toBe(1);
    expect(result.removedObjects).toBe(1);

    // Expired row + object gone.
    expect(await getMedia(pool, userId, expired.id)).toBeNull();
    expect(await storage.headObject(expired.storageKey)).toBeNull();

    // Protected and fresh rows + objects survive.
    expect(await getMedia(pool, userId, protectedMedia.id)).not.toBeNull();
    expect(await storage.headObject(protectedMedia.storageKey)).not.toBeNull();
    expect(await getMedia(pool, userId, fresh.id)).not.toBeNull();
    expect(await storage.headObject(fresh.storageKey)).not.toBeNull();

    // Temp dirs: orphan swept, fresh kept.
    expect(result.sweptTempDirs).toBeGreaterThanOrEqual(1);
    await expect(statSafe(orphan)).resolves.toBe(false);
    await expect(statSafe(freshTmp)).resolves.toBe(true);
    await rm(freshTmp, { recursive: true, force: true });

    // Second pass is a no-op — idempotent.
    const again = await runCleanup({ pool, storage, env, logger });
    expect(again.expiredMedia).toBe(0);
  }, 60_000);
});

async function statSafe(path: string): Promise<boolean> {
  try {
    const { stat } = await import("node:fs/promises");
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
