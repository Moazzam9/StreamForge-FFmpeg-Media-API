import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type Page } from "@playwright/test";

/**
 * Stage 8 demo experience: login page demo card, one-click demo sign-in,
 * seeded library — screenshots at 375/768/1024/1440.
 * Requires the API running with DEMO_MODE=true and `npm run seed` done.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = join(HERE, "screenshots", "demo");
const WIDTHS = [375, 768, 1024, 1440] as const;

async function shot(page: Page, name: string) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    await page.waitForTimeout(250);
    const scrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(scrollWidth, `horizontal overflow @${width}px on ${name}`).toBeLessThanOrEqual(width);
    await page.screenshot({ path: join(SHOTS, `${name}-${width}.png`), fullPage: true });
  }
}

test.beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
});

test("demo login card + seeded library screenshots", async ({ page }) => {
  // Fresh context → logged out → login page with demo card.
  await page.goto("/#/login");
  await expect(
    page.getByRole("heading", { name: "StreamForge" }),
  ).toBeVisible();
  await expect(page.getByText("Public demo")).toBeVisible();
  await shot(page, "login-demo");

  // One-click demo sign-in.
  await page.getByRole("button", { name: "Sign in as demo user" }).click();
  await expect(
    page.getByRole("heading", { name: "Upload & transcode" }),
  ).toBeVisible({ timeout: 30_000 });
  // Demo banner + try-it guide visible.
  await expect(page.getByText(/Public demo — signed in as/)).toBeVisible();
  await expect(page.getByText("Try it")).toBeVisible();

  // Seeded media should appear in the media library.
  await page.goto("/#/media");
  await expect(page.getByRole("heading", { name: "Media library" })).toBeVisible();
  await expect(page.getByText(/Test card/).first()).toBeVisible({ timeout: 30_000 });
  await shot(page, "library-demo");

  // Dashboard with seeded jobs.
  await page.goto("/#/dashboard");
  await expect(
    page.getByRole("heading", { name: "Upload & transcode" }),
  ).toBeVisible();
  await shot(page, "dashboard-demo");
});
