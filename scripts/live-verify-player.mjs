// Final live verification: demo-login → seeded jobs → Play → HLS playback.
import { chromium } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const BASE = process.argv[2] ?? "https://site--streamforge-api--8cqwt4yqpkph.code.run";
const OUT = resolve("docs/screenshots");
mkdirSync(OUT, { recursive: true });

async function gotoRetry(page, url, tries = 8) {
  for (let i = 0; i < tries; i++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
      return;
    } catch {
      await page.waitForTimeout(5000);
    }
  }
  throw new Error(`could not load ${url}`);
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const consoleErrors = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));

await gotoRetry(page, `${BASE}/`);
const demoBtn = page.getByRole("button", { name: /live demo/i });
if (await demoBtn.count()) {
  await demoBtn.first().click();
} else {
  await gotoRetry(page, `${BASE}/#/login`);
  await page.getByRole("button", { name: /demo/i }).first().click();
}
await page.waitForTimeout(4000);

const me = await page.evaluate(async () => {
  const r = await fetch("/api/auth/me", { credentials: "same-origin" });
  return { status: r.status, body: r.ok ? await r.json() : null };
});
console.log("demo-login me:", me.status, me.body?.email ?? "");

const jobs = await page.evaluate(async () => {
  const r = await fetch("/api/jobs?limit=20", { credentials: "same-origin" });
  return r.ok ? r.json() : { error: r.status };
});
console.log("jobs:", Array.isArray(jobs) ? jobs.map((j) => `${j.status}:${j.id.slice(0, 8)}`).join(", ") : JSON.stringify(jobs));

// HLS check on the first completed job (auth cookie).
const completed = Array.isArray(jobs) ? jobs.find((j) => j.status === "completed") : null;
if (completed) {
  const hls = await page.evaluate(async (id) => {
    const r = await fetch(`/api/jobs/${id}/hls/master.m3u8`, { credentials: "same-origin" });
    const text = await r.text();
    return { status: r.status, head: text.slice(0, 200) };
  }, completed.id);
  console.log("master.m3u8:", hls.status, JSON.stringify(hls.head));
}

// Player screenshots at both widths.
for (const [w, h] of [[1440, 900], [375, 812]]) {
  await page.setViewportSize({ width: w, height: h });
  await gotoRetry(page, `${BASE}/#/dashboard`);
  await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {}); // clear any open modal
  await page.waitForTimeout(2000);
  const playBtn = page.getByRole("button", { name: /^\s*play\s*$/i }).first();
  try {
    await playBtn.waitFor({ timeout: 30000 });
  } catch {
    console.log(`player-${w}.png SKIPPED — no Play button; buttons:`,
      await page.evaluate(() => [...document.querySelectorAll("button")].map((b) => b.textContent.trim()).filter(Boolean).slice(0, 20)));
    continue;
  }
  await playBtn.click();
  await page.waitForSelector("video", { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${OUT}/player-${w}.png` });
  console.log(`player-${w}.png`);
}

// Reload persistence check (refresh cookie).
await gotoRetry(page, `${BASE}/#/dashboard`);
await page.waitForTimeout(2500);
const meAfter = await page.evaluate(async () => (await fetch("/api/auth/me", { credentials: "same-origin" })).status);
console.log("session after reload:", meAfter);

const unauth = await page.evaluate(async () => (await fetch("/api/media", { credentials: "omit" })).status);
console.log("unauth /api/media:", unauth);
console.log("console errors:", consoleErrors.length ? consoleErrors.slice(0, 5) : "none");
await browser.close();
console.log("DONE");
