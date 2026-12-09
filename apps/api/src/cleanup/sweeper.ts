import type pg from "pg";
import type { Env } from "../config/env.js";
import type { Logger } from "../plugins/logger.js";
import type { StorageDriver } from "../storage/driver.js";
import { deleteMediaById, listExpiredMedia } from "../db/media.js";
import { sweepTempDirs } from "../worker/index.js";

export interface CleanupDeps {
  pool: pg.Pool;
  storage: StorageDriver;
  env: Env;
  logger: Logger;
  /** Injectable clock for tests. */
  now?: Date;
}

export interface CleanupResult {
  expiredMedia: number;
  removedObjects: number;
  objectFailures: number;
  sweptTempDirs: number;
}

/**
 * One cleanup pass:
 *  1. Delete storage objects + rows for media past `expires_at`
 *     (protected/seeded rows are never selected).
 *  2. Sweep orphaned sf-/streamforge- temp dirs older than the job
 *     timeout — leftovers from crashed workers or killed uploads.
 * Idempotent and safe to run on any interval or repeatedly.
 */
export async function runCleanup(deps: CleanupDeps): Promise<CleanupResult> {
  const { pool, storage, env, logger } = deps;
  const now = deps.now ?? new Date();
  const result: CleanupResult = {
    expiredMedia: 0,
    removedObjects: 0,
    objectFailures: 0,
    sweptTempDirs: 0,
  };

  const expired = await listExpiredMedia(pool, now);
  for (const row of expired) {
    try {
      await storage.deleteObject(row.storage_key);
      result.removedObjects += 1;
    } catch (err) {
      // Keep the row if the object couldn't be removed — retry next pass
      // rather than losing track of the bytes.
      result.objectFailures += 1;
      logger.warn(
        { mediaId: row.id, storageKey: row.storage_key, err },
        "cleanup: storage delete failed, keeping row",
      );
      continue;
    }
    await deleteMediaById(pool, row.id);
    result.expiredMedia += 1;
  }

  result.sweptTempDirs = await sweepTempDirs(env.JOB_TIMEOUT_MS + 5 * 60_000);

  if (result.expiredMedia > 0 || result.sweptTempDirs > 0) {
    logger.info(result, "cleanup pass complete");
  }
  return result;
}

/** Periodic sweeper. Returns a stop function; interval is unref'd. */
export function startCleanupScheduler(deps: CleanupDeps): () => void {
  const intervalMs = deps.env.CLEANUP_INTERVAL_MINUTES * 60_000;
  if (intervalMs <= 0) return () => {};
  const timer = setInterval(() => {
    void runCleanup(deps).catch((err) => {
      deps.logger.error({ err }, "cleanup pass failed");
    });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
