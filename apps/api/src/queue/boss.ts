import PgBoss from "pg-boss";
import type { Env } from "../config/env.js";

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
  await boss.createQueue(env.TRANSCODE_QUEUE);
  // Verify the queue row actually landed — boss.send() silently returns
  // null when pgboss.queue has no row for the name (JOIN yields 0 rows).
  const queue = await boss.getQueue(env.TRANSCODE_QUEUE);
  console.info(
    `[pg-boss] queue '${env.TRANSCODE_QUEUE}' ${queue ? "ready" : "MISSING AFTER createQueue"} on ${env.DATABASE_URL_DIRECT.replace(/:[^:@/]+@/, ":***@")}`,
  );
  return boss;
}
