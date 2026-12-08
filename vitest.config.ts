import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "apps/api/src/**/*.test.ts",
      "packages/shared/src/**/*.test.ts",
    ],
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 90000,
    env: {
      // Integration tests must not start the pg-boss worker or hit rate limits.
      RUN_WORKER_IN_API: "false",
      // Isolate test jobs from any dev worker sharing the same database.
      TRANSCODE_QUEUE: "transcode-test",
      AUTH_RATE_LIMIT_MAX: "10000",
      RATE_LIMIT_MAX: "100000",
    },
  },
  resolve: {
    alias: {
      "@streamforge/shared": new URL(
        "./packages/shared/src/index.ts",
        import.meta.url,
      ).pathname,
    },
  },
});
