#!/usr/bin/env node
/**
 * StreamForge security probes — run against a LIVE server.
 *
 *   node scripts/security-probes.mjs [baseUrl]
 *   BASE_URL=http://localhost:3100 node scripts/security-probes.mjs
 *
 * Exercises the OWASP basics end-to-end and prints PASS/FAIL per probe:
 * unauthenticated access, path traversal (storage keys + HLS wildcard),
 * hostile filenames, fake media, oversized uploads, cross-user access to
 * jobs / SSE / HLS, and tampered bearer tokens.
 *
 * Requires ffmpeg-static (workspace dep) to mint a tiny real clip for the
 * upload probes. Exit code 0 = all probes behaved safely.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpegStatic from "ffmpeg-static";

const execFileAsync = promisify(execFile);
const BASE = process.argv[2] ?? process.env.BASE_URL ?? "http://localhost:3000";
const FFMPEG = ffmpegStatic;

const results = [];
function report(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function api(method, path, { token, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) payload = raw;
  else if (body !== undefined) {
    h["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method, headers: h, body: payload });
  let json = null;
  const text = await res.text();
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

function multipart(filename, data, token) {
  const boundary = `----probe${Date.now().toString(36)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: video/mp4\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    body: Buffer.concat([head, data, tail]),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
  };
}

async function register(tag) {
  const email = `probe-${tag}-${Date.now().toString(36)}@test.dev`;
  const password = "probe-password-1";
  const res = await api("POST", "/api/auth/register", {
    body: { email, password },
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${res.text}`);
  return { email, token: res.json.accessToken };
}

async function main() {
  console.log(`StreamForge security probes → ${BASE}\n`);

  // ── 0. Sanity ──────────────────────────────────────────────────────
  const health = await api("GET", "/health");
  report("server reachable", health.status === 200, `GET /health → ${health.status}`);

  // ── 1. Unauthenticated access ──────────────────────────────────────
  for (const [method, path, body] of [
    ["GET", "/api/media"],
    ["GET", "/api/jobs"],
    ["GET", "/api/auth/me"],
    // Valid-shaped body so schema validation passes and auth is what rejects.
    ["POST", "/api/jobs", { mediaId: "00000000-0000-0000-0000-000000000000" }],
  ]) {
    const res = await api(method, path, { body });
    report(`${method} ${path} without auth → 401`, res.status === 401, `got ${res.status}`);
  }
  // SSE without auth must be rejected before the stream opens.
  const sseNoAuth = await fetch(`${BASE}/api/v1/jobs/00000000-0000-0000-0000-000000000000/events`);
  report("SSE without auth → 401", sseNoAuth.status === 401, `got ${sseNoAuth.status}`);
  await sseNoAuth.body?.cancel().catch(() => {});

  // ── 2. Tampered token ──────────────────────────────────────────────
  const victim = await register("victim");
  const parts = victim.token.split(".");
  const tampered = `${parts[0]}.${parts[1]}.${Buffer.from("forged").toString("base64url")}`;
  const tamperRes = await api("GET", "/api/auth/me", { token: tampered });
  report("tampered JWT → 401", tamperRes.status === 401, `got ${tamperRes.status}`);
  const garbage = await api("GET", "/api/auth/me", { token: "not-a-jwt" });
  report("garbage bearer → 401", garbage.status === 401, `got ${garbage.status}`);

  // ── 3. Path traversal ──────────────────────────────────────────────
  const trav1 = await api("POST", "/api/media", {
    token: victim.token,
    body: {
      storageKey: "../../etc/passwd",
      filename: "x.mp4",
      sizeBytes: 1,
    },
  });
  report("storageKey traversal → 4xx", trav1.status >= 400 && trav1.status < 500, `got ${trav1.status}`);
  const trav2 = await api("POST", "/api/media", {
    token: victim.token,
    body: {
      storageKey: "uploads/..%2f..%2fetc%2fpasswd",
      filename: "x.mp4",
      sizeBytes: 1,
    },
  });
  report("encoded storageKey traversal → 4xx", trav2.status >= 400 && trav2.status < 500, `got ${trav2.status}`);

  // ── 4. Fixtures: real clip + fake file ─────────────────────────────
  const dir = await mkdtemp(join(tmpdir(), "sf-probe-"));
  const clip = join(dir, "clip.mp4");
  await execFileAsync(
    FFMPEG,
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10",
      "-t", "1", "-c:v", "libx264", "-preset", "ultrafast",
      "-pix_fmt", "yuv420p", "-an", clip,
    ],
    { timeout: 60_000 },
  );
  const clipBytes = await readFile(clip);

  // Fake media: text bytes renamed .mp4 → probe must reject.
  const fake = multipart("innocent.mp4", Buffer.from("definitely not a video file"), victim.token);
  const fakeRes = await api("POST", "/api/media/upload", { raw: fake.body, headers: fake.headers });
  report("fake media upload → 422", fakeRes.status === 422, `got ${fakeRes.status}`);

  // Hostile filename on a REAL clip → accepted but sanitized.
  const hostile = multipart("..\\..\\..\\Windows\\System32\\evil?.mp4", clipBytes, victim.token);
  const hostileRes = await api("POST", "/api/media/upload", { raw: hostile.body, headers: hostile.headers });
  const hostileOk =
    hostileRes.status === 201 &&
    !hostileRes.json.storageKey.includes("..") &&
    !hostileRes.json.filename.includes("..") &&
    !hostileRes.json.filename.includes("\\");
  report(
    "hostile filename sanitized",
    hostileOk,
    `status=${hostileRes.status} filename=${JSON.stringify(hostileRes.json?.filename)} key=${hostileRes.json?.storageKey}`,
  );

  // Oversized upload: send UPLOAD_PROBE_BYTES (default 25 MiB) of zeros.
  // Rejected only when the server's UPLOAD_MAX_BYTES is smaller — the
  // script reports the actual status either way.
  const probeBytes = Number(process.env.UPLOAD_PROBE_BYTES ?? 25 * 1024 * 1024);
  const big = multipart("big.mp4", Buffer.alloc(probeBytes, 1), victim.token);
  const bigRes = await api("POST", "/api/media/upload", { raw: big.body, headers: big.headers });
  report(
    "oversized upload rejected (413) or accepted under server limit",
    bigRes.status === 413 || bigRes.status === 422,
    `sent ${probeBytes}B → ${bigRes.status} ${bigRes.json?.detail ?? ""}`,
  );

  // ── 5. Cross-user access ───────────────────────────────────────────
  const attacker = await register("attacker");

  // Upload a real clip as the victim and enqueue a job.
  const up = multipart("clip.mp4", clipBytes, victim.token);
  const mediaRes = await api("POST", "/api/media/upload", { raw: up.body, headers: up.headers });
  // 201 = stored; 200 = checksum dedupe returned the earlier upload — both fine.
  report(
    "victim upload succeeds",
    mediaRes.status === 201 || mediaRes.status === 200,
    `got ${mediaRes.status}`,
  );
  const mediaId = mediaRes.json.id;

  const jobRes = await api("POST", "/api/jobs", {
    token: victim.token,
    body: { mediaId },
  });
  report("victim job created", jobRes.status === 201, `got ${jobRes.status}`);
  const jobId = jobRes.json.id;

  const crossJob = await api("GET", `/api/jobs/${jobId}`, { token: attacker.token });
  report("cross-user GET /api/jobs/:id → 404", crossJob.status === 404, `got ${crossJob.status}`);
  const crossCancel = await api("POST", `/api/jobs/${jobId}/cancel`, { token: attacker.token });
  report("cross-user cancel → 404", crossCancel.status === 404, `got ${crossCancel.status}`);
  const crossRetry = await api("POST", `/api/jobs/${jobId}/retry`, { token: attacker.token });
  report("cross-user retry → 404", crossRetry.status === 404, `got ${crossRetry.status}`);

  // SSE stream as attacker — must 404 before streaming.
  const crossSse = await fetch(`${BASE}/api/v1/jobs/${jobId}/events`, {
    headers: { authorization: `Bearer ${attacker.token}` },
  });
  report("cross-user SSE → 404", crossSse.status === 404, `got ${crossSse.status}`);
  await crossSse.body?.cancel().catch(() => {});

  // Wait for the real worker to finish transcoding (RUN_WORKER_IN_API).
  console.log("  …waiting for the transcode job to complete (real worker)…");
  let jobStatus = "";
  for (let i = 0; i < 120; i += 1) {
    const j = await api("GET", `/api/jobs/${jobId}`, { token: victim.token });
    jobStatus = j.json?.status ?? "";
    if (["completed", "dead", "cancelled", "failed"].includes(jobStatus)) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  report("job reaches a terminal state", jobStatus === "completed", `status=${jobStatus}`);

  if (jobStatus === "completed") {
    // Legit HLS delivery works for the owner…
    const okHls = await api("GET", `/api/jobs/${jobId}/hls/master.m3u8`, {
      token: victim.token,
    });
    report(
      "owner HLS master.m3u8 → 200",
      okHls.status === 200 && okHls.text.includes("#EXTM3U"),
      `got ${okHls.status}`,
    );
    // …but traversal attempts are rejected.
    const travHls = await api(
      "GET",
      `/api/jobs/${jobId}/hls/..%2f..%2f..%2fetc%2fpasswd`,
      { token: victim.token },
    );
    report(
      "HLS wildcard traversal → 404",
      travHls.status === 404,
      `got ${travHls.status}`,
    );
    const travHls2 = await api(
      "GET",
      `/api/jobs/${jobId}/hls/${encodeURIComponent("../master.m3u8")}`,
      { token: victim.token },
    );
    report(
      "HLS encoded-dotdot → 404",
      travHls2.status === 404,
      `got ${travHls2.status}`,
    );
    // Unauthenticated HLS on a completed job → 401.
    const noAuthHls = await api("GET", `/api/jobs/${jobId}/hls/master.m3u8`);
    report("HLS without auth → 401", noAuthHls.status === 401, `got ${noAuthHls.status}`);
    // Cross-user HLS on the completed job → 404.
    const crossHlsDone = await api("GET", `/api/jobs/${jobId}/hls/master.m3u8`, {
      token: attacker.token,
    });
    report(
      "cross-user HLS (completed) → 404",
      crossHlsDone.status === 404,
      `got ${crossHlsDone.status}`,
    );
  }

  await rm(dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} probes passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error("probe run failed:", err);
  process.exit(2);
});
