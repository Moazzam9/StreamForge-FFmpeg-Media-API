import { defineConfig } from "@playwright/test";

/**
 * E2E: boots the real API (with in-process worker) and the Vite dev
 * server, then drives a real browser through upload → live progress →
 * HLS playback. Uses channel "chrome"/"msedge" because Playwright's
 * bundled Chromium lacks H.264 decode (our pipeline outputs h264/aac).
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 300_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: "e2e/test-results",
  use: {
    baseURL: "http://localhost:5173",
    channel: "chrome",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: "npx tsx src/index.ts",
      cwd: "apps/api",
      url: "http://localhost:3000/health",
      reuseExistingServer: true,
      timeout: 90_000,
    },
    {
      command: "npm run dev",
      cwd: "apps/web",
      url: "http://localhost:5173",
      reuseExistingServer: true,
      timeout: 60_000,
    },
  ],
});
