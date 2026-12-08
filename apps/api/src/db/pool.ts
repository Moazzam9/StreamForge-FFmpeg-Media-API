import pg from "pg";
import type { Env } from "../config/env.js";

const { Pool } = pg;

export function createPool(env: Pick<Env, "DATABASE_URL">): pg.Pool {
  return new Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}
