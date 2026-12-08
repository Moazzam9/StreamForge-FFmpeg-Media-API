import { buildApp } from "./app.js";

const app = await buildApp();

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, "api shutting down");
  await app.close();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ port: app.env.PORT, host: app.env.HOST });
} catch (err) {
  app.log.error({ err }, "failed to start server");
  process.exit(1);
}
