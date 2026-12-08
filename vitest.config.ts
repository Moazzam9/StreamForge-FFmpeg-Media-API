import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "apps/api/src/**/*.test.ts",
      "packages/shared/src/**/*.test.ts",
    ],
    environment: "node",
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
