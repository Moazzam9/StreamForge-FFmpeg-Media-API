// Captures README screenshots from the LIVE deployment.
// Usage: node scripts/capture-live-screenshots.mjs [baseUrl]
import { chromium } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const BASE = process.argv[2] ?? "https://site--streamforge-api--8cqwt4yqpkph.code.run";
const OUT = resolve("docs/screenshots");
mkdirSync(OUT, { recursive: true });

async function gotoRetry(page, url, tries = 6) {
  for (let i = 0; i < tries; i++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
      return;
    } catch (err) {
      console.log(`goto ${url} attempt ${i + 1} failed: ${err.message.split("\n")[0]}`);
      await page.waitForTimeout(5000);
    }
  }
  throw new Error(`could not load ${url}`);
}

async function shotLanding(browser, width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  await gotoRetry(page, `${BASE}/`);
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/landing-${width}.png`, fullPage: false });
  await page.close();
  console.log(`landing-${width}.png`);
}

async function shotApp(browser, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const page = await ctx.newPage();
  await gotoRetry(page, `${BASE}/`);
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  const demoBtn = page.getByRole("button", { name: /live demo/i });
  if (await demoBtn.count()) {
    await demoBtn.first().click();
  } else {
    await gotoRetry(page, `${BASE}/login`);
    await page.getByRole("button", { name: /demo/i }).first().click();
  }
  await page.waitForSelector("text=/transcode jobs|media library|upload/i", { timeout: 45000 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/dashboard-${width}.png`, fullPage: false });
  console.log(`dashboard-${width}.png`);

  const playBtn = page.getByRole("button", { name: /^play$/i }).first();
  if (await playBtn.count()) {
    await playBtn.click();
    await page.waitForSelector("video", { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(4000);
    await page.screenshot({ path: `${OUT}/player-${width}.png`, fullPage: false });
    console.log(`player-${width}.png`);
  } else {
    console.log(`player-${width}.png SKIPPED (no Play button)`);
  }
  await ctx.close();
}

const browser = await chromium.launch();
for (const [w, h] of [[1440, 900], [375, 812]]) await shotLanding(browser, w, h);
await shotApp(browser, 1440, 900);
await shotApp(browser, 375, 812);
await browser.close();
console.log("done");
