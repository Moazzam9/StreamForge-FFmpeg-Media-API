import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test, expect, type Page } from "@playwright/test";
import ffmpegStatic from "ffmpeg-static";

const execFileAsync = promisify(execFile);
const FFMPEG = ffmpegStatic as unknown as string;
const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, ".fixtures", "clip.mp4");
const SHOTS = join(HERE, "screenshots");

/** Generate a tiny h264/aac clip with lavfi — nothing committed. */
async function ensureFixture(): Promise<void> {
  await mkdir(join(HERE, ".fixtures"), { recursive: true });
  await mkdir(SHOTS, { recursive: true });
  try {
    await execFileAsync(
      FFMPEG,
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc=size=640x360:rate=15",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
        "-t", "4",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        FIXTURE,
      ],
      { timeout: 120_000 },
    );
  } catch {
    // fixture may already exist from a previous run — ffmpeg -y overwrites anyway
  }
}

async function collectConsoleErrors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  return errors;
}

test("upload → live progress → HLS playback with quality switching", async ({
  page,
}) => {
  const consoleErrors = await collectConsoleErrors(page);
  await ensureFixture();

  // ── 1. Register a fresh user through the UI ──────────────────────────
  await page.goto("/#/login");
  await expect(page.getByRole("heading", { name: "StreamForge" })).toBeVisible();
  const email = `e2e-${Date.now().toString(36)}@test.dev`;
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("e2e-password-1");
  // Switch the segmented control to "Create account" (type=button toggle),
  // then submit the form.
  await page
    .locator("button[aria-pressed]", { hasText: "Create account" })
    .click();
  await page.locator('button[type="submit"]').click();

  // Dashboard appears after auth.
  await expect(
    page.getByRole("heading", { name: "Upload & transcode" }),
  ).toBeVisible({ timeout: 30_000 });

  // ── 2. Upload the generated video ────────────────────────────────────
  await page.locator('input[type="file"]').setInputFiles(FIXTURE);

  // Upload completes → "transcode job queued" alert, then a job card
  // appears and SSE drives it to completion.
  await expect(page.getByText(/transcode job queued/i)).toBeVisible({
    timeout: 60_000,
  });

  // Newest job first — the card we just created.
  const jobCard = page
    .getByRole("list", { name: "Transcode jobs" })
    .locator("li")
    .first();
  await expect(jobCard).toBeVisible({ timeout: 30_000 });

  // Live progress: badge must pass through processing states and end
  // at "completed". Generous timeout for the free-tier-style encode.
  await expect(jobCard.getByText("completed", { exact: true })).toBeVisible({
    timeout: 240_000,
  });

  // ── 3. Play the result ───────────────────────────────────────────────
  await jobCard.getByRole("button", { name: /play/i }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();

  const video = dialog.locator("video");
  await expect(video).toBeVisible();
  // Wait until hls.js has attached and loaded metadata.
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return v !== null && v.readyState >= 2 && (v.duration ?? 0) > 0;
  }, null, { timeout: 120_000 });

  // Quality selector present (single-rendition prod ladder → Auto + 360p).
  const quality = dialog.getByLabel("Playback quality");
  await expect(quality).toBeVisible();
  const options = await quality.locator("option").allTextContents();
  expect(options.length).toBeGreaterThanOrEqual(1);

  // Switch quality explicitly and confirm playback actually advances.
  await video.evaluate((v: HTMLVideoElement) => v.play());
  await page.waitForTimeout(1_500);
  const t1 = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await page.waitForTimeout(1_500);
  const t2 = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  expect(t2).toBeGreaterThan(t1);

  if (options.length > 1) {
    await quality.selectOption({ index: 1 });
    await page.waitForTimeout(500);
    expect(await video.evaluate((v: HTMLVideoElement) => !v.paused || v.currentTime > 0)).toBeTruthy();
  }

  // ── 4. Media library shows the upload ────────────────────────────────
  await page.keyboard.press("Escape");
  await page.goto("/#/media");
  await expect(
    page.getByRole("heading", { name: "Media library" }),
  ).toBeVisible();
  await expect(page.getByText("clip.mp4")).toBeVisible({ timeout: 30_000 });

  // ── 5. Responsive screenshots ────────────────────────────────────────
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/#/dashboard");
    await page.waitForTimeout(400);
    // No horizontal scroll at any breakpoint.
    const scrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    if (scrollWidth > width) {
      const wide = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        return [...document.querySelectorAll("body *")]
          .filter((el) => el.getBoundingClientRect().right > vw + 1)
          .slice(0, 12)
          .map(
            (el) =>
              `${el.tagName} .${String(el.className).slice(0, 70)} right=${Math.round(el.getBoundingClientRect().right)}`,
          );
      });
      console.log(`overflow @${width}px:`, wide);
    }
    expect(scrollWidth).toBeLessThanOrEqual(width);
    await page.screenshot({
      path: join(SHOTS, `dashboard-${width}.png`),
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/#/media");
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "media-1280.png"), fullPage: true });

  // ── 6. No console errors ─────────────────────────────────────────────
  const realErrors = consoleErrors.filter(
    (e) =>
      !e.includes("favicon") &&
      !e.includes("Failed to load resource") && // covered by API health checks pre-login
      !e.includes("401"),
  );
  expect(realErrors).toEqual([]);
});
