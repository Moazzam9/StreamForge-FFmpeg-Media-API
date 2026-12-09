import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import type pg from "pg";
import type PgBoss from "pg-boss";
import { loadEnv, type Env } from "./config/env.js";
import { createPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { createBoss } from "./queue/boss.js";
import { createStorageDriver } from "./storage/index.js";
import type { StorageDriver } from "./storage/driver.js";
import { createLogger } from "./plugins/logger.js";
import { registerErrorHandlers } from "./plugins/errors.js";
import { registerAuth } from "./plugins/auth.js";
import { healthRoutes } from "./routes/health.js";
import { jobRoutes } from "./routes/jobs.js";
import { mediaRoutes } from "./routes/media.js";
import { authRoutes } from "./routes/auth.js";
import { uploadRoutes } from "./routes/upload.js";
import { registerWorker } from "./worker/index.js";
import { JobEventBus } from "./events/bus.js";
import { eventRoutes } from "./routes/events.js";
import { hlsRoutes } from "./routes/hls.js";
import { runCleanup, startCleanupScheduler } from "./cleanup/sweeper.js";
import { registerWebStatic } from "./routes/static.js";

declare module "fastify" {
  interface FastifyInstance {
    env: Env;
    db: pg.Pool;
    boss: PgBoss;
    storage: StorageDriver;
    eventBus: JobEventBus;
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
    /** Optional SPA fallback installed by routes/static.ts. */
    spaFallback?: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => unknown;
  }
}

export async function buildApp(): Promise<FastifyInstance> {
  const env = loadEnv();
  const logger = createLogger(env);

  const app = Fastify({
    loggerInstance: logger,
    genReqId: () => crypto.randomUUID(),
    trustProxy: true,
  });

  app.decorate("env", env);
  app.decorate("db", createPool(env));
  app.decorate("storage", createStorageDriver(env));
  app.decorate("boss", await createBoss(env));
  const eventBus = new JobEventBus(env);
  app.decorate("eventBus", eventBus);
  eventBus.start();

  registerErrorHandlers(app, logger);
  // Cookie parsing must be registered before the auth hook reads
  // request.cookies (sf_access fallback for EventSource).
  await app.register(cookie);
  registerAuth(app);
  await app.register(multipart, {
    throwFileSizeLimit: true,
    limits: {
      fileSize: env.UPLOAD_MAX_BYTES,
      files: 1,
      fields: 8,
    },
  });
  await app.register(rateLimit, {
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW,
    // 429s surface through the RFC 7807 error handler.
  });

  await app.register(cors, {
    origin: env.corsOrigins,
    credentials: true,
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: "StreamForge API",
        description:
          "Media processing service: upload → transcode → adaptive HLS.",
        version: "0.2.0",
      },
      servers: [{ url: `http://localhost:${env.PORT}` }],
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
        },
      },
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  // Apply migrations before serving traffic.
  const applied = await runMigrations(app.db);
  if (applied.length > 0) {
    app.log.info({ applied }, "migrations applied");
  }

  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(mediaRoutes);
  await app.register(uploadRoutes);
  await app.register(jobRoutes);
  await app.register(eventRoutes);
  await app.register(hlsRoutes);

  // Serve the built SPA on the same origin (single-service deploy).
  // No-op when apps/web/dist doesn't exist (dev without a build, tests).
  await registerWebStatic(app);

  // In-process worker for production (RUN_WORKER_IN_API=true).
  if (env.runWorkerInApi) {
    await registerWorker({
      pool: app.db,
      boss: app.boss,
      storage: app.storage,
      env,
      logger,
    });
  }

  // Expired visitor media + orphaned temp files. One pass at boot, then
  // on CLEANUP_INTERVAL_MINUTES. Never blocks startup on failure.
  const cleanupDeps = {
    pool: app.db,
    storage: app.storage,
    env,
    logger,
  };
  void runCleanup(cleanupDeps).catch((err) => {
    logger.warn({ err }, "startup cleanup pass failed");
  });
  const stopCleanup = startCleanupScheduler(cleanupDeps);

  app.addHook("onClose", async () => {
    stopCleanup();
    await eventBus.stop();
    await app.boss.stop({ graceful: true, timeout: 10_000 });
    await app.db.end();
  });

  return app;
}
