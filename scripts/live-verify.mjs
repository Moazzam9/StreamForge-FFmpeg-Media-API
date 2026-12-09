// Live end-to-end verification + screenshots against the PUBLIC deployment.
// Registers a throwaway user, uploads a real clip, watches SSE to completion,
// then captures dashboard + player screenshots at 1440 and 375.
// Usage: node scripts/live-verify.mjs [baseUrl] [videoPath]
import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const BASE = process.argv[2] ?? "https://site--streamforge-api--8cqwt4yqpkph.code.run";
const VIDEO = process.argv[3] ?? "/tmp/sf-live-test.mp4";
const OUT = resolve("docs/screenshots");
mkdirSync(OUT, { recursive: true });

const email = `audit-${Date.now()}@streamforge.dev`;
const password = `Audit!${Math.random().toString(36).slice(2)}xY9`;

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
page.on("console", (m) => { if (m.type() === "error") console.log("[console.error]", m.text()); });
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

await gotoRetry(page, `${BASE}/`);
console.log("landing loaded:", await page.title());

// ── Register a fresh audit user through the real API ──────────────────
const reg = await page.evaluate(async ({ email, password }) => {
  const res = await fetch("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ email, password }),
  });
  return { status: res.status, body: (await res.text()).slice(0, 200) };
}, { email, password });
console.log("register:", reg.status, reg.body);
if (reg.status !== 201 && reg.status !== 200) throw new Error("register failed");

// ── Upload the real clip (multipart, in-page so cookies apply) ────────
const videoB64 = readFileSync(VIDEO).toString("base64");
const up = await page.evaluate(async (b64) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const fd = new FormData();
  fd.append("file", new Blob([bytes], { type: "video/mp4" }), "audit-clip.mp4");
  const res = await fetch("/api/media/upload", { method: "POST", body: fd, credentials: "same-origin" });
  const text = await res.text();
  return { status: res.status, body: text, json: res.ok ? JSON.parse(text) : null };
}, videoB64);
console.log("upload:", up.status, (up.json ?? up.body).id ?? up.body.slice(0, 200));
if (up.status !== 200 && up.status !== 201) throw new Error("upload failed");
const mediaId = up.json.id;

// ── Create the transcode job ──────────────────────────────────────────
const jobRes = await page.evaluate(async (mediaId) => {
  const res = await fetch("/api/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ mediaId }),
  });
  const text = await res.text();
  return { status: res.status, body: text.slice(0, 300), json: res.ok ? JSON.parse(text) : null };
}, mediaId);
console.log("createJob:", jobRes.status, jobRes.body);
if (jobRes.status !== 200 && jobRes.status !== 201) throw new Error("job create failed");
const jobId = jobRes.json.id;
console.log("jobId:", jobId);

// ── Watch SSE progress until terminal ─────────────────────────────────
const sse = await page.evaluate(async (jobId) => {
  const res = await fetch(`/api/jobs/${jobId}/events`, { credentials: "same-origin" });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const events = [];
  const deadline = Date.now() + 8 * 60 * 1000;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
      if (dataLine) {
        try {
          const ev = JSON.parse(dataLine.slice(5).trim());
          events.push(`${ev.kind}:${ev.status ?? ""}:${ev.progress ?? ""}`);
          if (["completed", "dead", "cancelled"].includes(ev.status)) return { events, terminal: ev.status };
        } catch { /* partial frame */ }
      }
    }
  }
  return { events, terminal: "timeout" };
}, jobId);
console.log("SSE terminal:", sse.terminal);
console.log("SSE events:", sse.events.slice(0, 8).join(" | "), sse.events.length > 8 ? `…(${sse.events.length} total)` : "");

// ── Screenshots: dashboard + player at both widths ────────────────────
for (const [w, h] of [[1440, 900], [375, 812]]) {
  await page.setViewportSize({ width: w, height: h });
  await gotoRetry(page, `${BASE}/#/dashboard`);
  await page.waitForSelector("text=/jobs/i", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/dashboard-${w}.png` });
  console.log(`dashboard-${w}.png`);

  const playBtn = page.getByRole("button", { name: /^play$/i }).first();
  if (await playBtn.count()) {
    await playBtn.click();
    await page.waitForSelector("video", { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(5000);
    await page.screenshot({ path: `${OUT}/player-${w}.png` });
    console.log(`player-${w}.png`);
  } else {
    console.log(`player-${w}.png SKIPPED`);
  }
}

// ── Negative checks ───────────────────────────────────────────────────
const unauth = await page.evaluate(async () => (await fetch("/api/media", { credentials: "omit" })).status);
console.log("unauth /api/media status:", unauth);

await browser.close();
console.log("DONE jobId=" + jobId);
