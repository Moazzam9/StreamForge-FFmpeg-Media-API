import PgBoss from "pg-boss";
import type { Env } from "../config/env.js";
import { QUEUE_TRANSCODE } from "./queues.js";

export async function createBoss(env: Env): Promise<PgBoss> {
  // pg-boss requires a direct (non-pooled) connection for LISTEN/NOTIFY
  // and session state — never the pooled Neon URL.
  const boss = new PgBoss({
    connectionString: env.DATABASE_URL_DIRECT,
    schema: "pgboss",
    migrate: true,
  });
  boss.on("error", (err) => {
    // surfaced via the caller's logger decoration where available
    console.error("[pg-boss]", err);
  });
  await boss.start();
  await boss.createQueue(QUEUE_TRANSCODE);
  return boss;
}
