import { loadEnv } from "../config/env.js";
import { createPool } from "./pool.js";
import { runMigrations } from "./migrate.js";

const env = loadEnv();
const pool = createPool(env);

try {
  const applied = await runMigrations(pool);
  if (applied.length === 0) {
    console.log("No pending migrations.");
  } else {
    for (const name of applied) console.log(`Applied migration: ${name}`);
  }
} finally {
  await pool.end();
}
