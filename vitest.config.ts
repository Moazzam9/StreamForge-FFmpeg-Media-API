import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      // Enforced thresholds — keep these honest; raise as coverage grows.
      thresholds: {
        lines: 55,
        functions: 55,
        branches: 45,
        statements: 55,
      },
      include: [
        "apps/api/src/**/*.ts",
        "packages/shared/src/**/*.ts",
      ],
      exclude: [
        "**/*.test.ts",
        "**/*.integration.test.ts",
        "apps/api/src/seed.ts",
        "apps/api/src/index.ts",
        "apps/api/src/worker.ts",
        "apps/api/src/transcode/cli.ts",
        "apps/api/src/db/migrate-cli.ts",
      ],
    },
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
      // .env carries demo-safe limits (MAX_CONCURRENT_JOBS=2, DEMO_MODE=true)
      // that must not leak into the test suite — process.loadEnvFile would
      // re-inject them whenever a test deletes the var.
      MAX_CONCURRENT_JOBS: "0",
      DEMO_MODE: "false",
      // Keep SPA static serving off in tests unless a test opts in —
      // apps/web/dist may or may not exist depending on build state.
      WEB_DIST_DIR: "./__no_web_dist__",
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
