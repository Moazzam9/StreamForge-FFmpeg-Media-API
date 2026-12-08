import { loadEnv } from "./config/env.js";
import { createPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { createBoss } from "./queue/boss.js";
import { createStorageDriver } from "./storage/index.js";
import { createLogger } from "./plugins/logger.js";
import { registerWorker } from "./worker/index.js";

const env = loadEnv();
const logger = createLogger(env);

const pool = createPool(env);
const boss = await createBoss(env);
const storage = createStorageDriver(env);

const applied = await runMigrations(pool);
if (applied.length > 0) {
  logger.info({ applied }, "migrations applied");
}

await registerWorker({ pool, boss, storage, env, logger });

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, "worker shutting down");
  await boss.stop({ graceful: true, timeout: 30_000 });
  await pool.end();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

logger.info("worker process started");
