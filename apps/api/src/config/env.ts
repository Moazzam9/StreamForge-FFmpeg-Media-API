import { z } from "zod";

const boolFromEnv = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1")
  .optional();

const EnvSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace"])
    .default("info"),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),

  DATABASE_URL: z.string().url().startsWith("postgres"),
  DATABASE_URL_DIRECT: z.string().url().startsWith("postgres"),

  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default("./storage-data"),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("streamforge"),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: boolFromEnv,

  FFMPEG_PATH: z.string().optional(),
  FFPROBE_PATH: z.string().optional(),

  RUN_WORKER_IN_API: boolFromEnv,

  // ── Auth ──
  JWT_SECRET: z.string().min(32),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).default(30),
  COOKIE_SECURE: boolFromEnv,

  // ── Rate limiting ──
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
  RATE_LIMIT_WINDOW: z.string().default("1 minute"),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),

  // ── Per-user quotas ──
  QUOTA_MAX_MEDIA_PER_USER: z.coerce.number().int().min(1).default(100),
  QUOTA_MAX_ACTIVE_JOBS_PER_USER: z.coerce.number().int().min(1).default(5),
  QUOTA_MAX_MEDIA_BYTES_PER_USER: z.coerce
    .number()
    .int()
    .min(1)
    .default(50 * 1024 * 1024 * 1024), // 50 GiB

  // ── Background jobs / worker ──
  TRANSCODE_QUEUE: z.string().min(1).default("transcode"),
  TRANSCODE_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(3),
  JOB_RETRY_DELAY_SECONDS: z.coerce.number().int().min(1).default(15),
  JOB_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .default(60 * 60 * 1000), // 1h ceiling per ffmpeg run

  // ── Uploads ──
  UPLOAD_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .default(2 * 1024 * 1024 * 1024), // 2 GiB (under S3 single-PUT 5 GiB cap)
  UPLOAD_MAX_DURATION_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .default(4 * 60 * 60), // 4 hours
  /** Max frame dimensions accepted at upload; 0 = unlimited. */
  UPLOAD_MAX_WIDTH_PX: z.coerce.number().int().min(0).default(0),
  UPLOAD_MAX_HEIGHT_PX: z.coerce.number().int().min(0).default(0),
  /** Per-user uploads allowed per rolling 24h; 0 = unlimited. */
  QUOTA_MAX_UPLOADS_PER_DAY: z.coerce.number().int().min(0).default(0),
  /** Global cap on in-flight jobs across all users; 0 = unlimited. */
  MAX_CONCURRENT_JOBS: z.coerce.number().int().min(0).default(0),
  /** Visitor uploads expire after this many hours; 0 = never. */
  MEDIA_TTL_HOURS: z.coerce.number().int().min(0).default(0),
  /** How often the cleanup sweeper runs; 0 disables the interval. */
  CLEANUP_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(60),

  // ── Demo mode / seeding ──
  DEMO_MODE: boolFromEnv,
  /** Directory containing the built SPA (index.html). Auto-detected if unset. */
  WEB_DIST_DIR: z.string().optional(),
  DEMO_USER_EMAIL: z.string().email().default("demo@streamforge.dev"),
  DEMO_USER_PASSWORD: z
    .string()
    .min(8)
    .max(128)
    .default("demo-streamforge"),
  SEED_SAMPLE_COUNT: z.coerce.number().int().min(0).max(10).default(3),
  ALLOWED_VIDEO_CODECS: z
    .string()
    .default("h264,hevc,vp8,vp9,av1,mpeg4,mpeg2video,prores,dnxhd,theora")
    .transform((v) =>
      v
        .split(",")
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean),
    ),
});

export type Env = z.infer<typeof EnvSchema> & {
  corsOrigins: string[];
  runWorkerInApi: boolean;
  s3ForcePathStyle: boolean;
  cookieSecure: boolean;
  demoMode: boolean;
};

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("\n");
}

/** Load `.env` files (cwd first, then repo root) without overriding real env vars. */
function loadDotEnvFiles(): void {
  if (typeof process.loadEnvFile !== "function") return;
  for (const candidate of [".env", "../.env", "../../.env"]) {
    try {
      process.loadEnvFile(candidate);
      return; // first found wins
    } catch {
      // not present or unreadable — try next
    }
  }
}

/** Parse and validate process.env. Throws with a readable report on failure. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  loadDotEnvFiles();
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(
      `Invalid environment configuration:\n${formatIssues(parsed.error)}`,
    );
  }
  const env = parsed.data;

  const missing: string[] = [];
  if (env.STORAGE_DRIVER === "s3") {
    if (!env.S3_ENDPOINT) missing.push("S3_ENDPOINT");
    if (!env.S3_ACCESS_KEY_ID) missing.push("S3_ACCESS_KEY_ID");
    if (!env.S3_SECRET_ACCESS_KEY) missing.push("S3_SECRET_ACCESS_KEY");
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables for STORAGE_DRIVER=s3:\n${missing
        .map((m) => `  - ${m}`)
        .join("\n")}`,
    );
  }

  // ── Production boot guards ──
  // A public demo deploy must never come up with dev defaults or
  // localhost-only settings. Each failure names the variable to set.
  if (env.NODE_ENV === "production") {
    const problems: string[] = [];

    if (/^(change-?me|dev|test|secret|password|demo|example|your[-_]|streamforge)/i.test(env.JWT_SECRET)) {
      problems.push(
        "JWT_SECRET looks like a default/placeholder — set a random 32+ char secret",
      );
    }
    if (!source.CORS_ORIGIN || env.CORS_ORIGIN === "http://localhost:5173") {
      problems.push(
        "CORS_ORIGIN is unset or still the localhost default — set the public origin",
      );
    }
    if (source.COOKIE_SECURE === "false") {
      problems.push(
        "COOKIE_SECURE=false in production — the deployment serves HTTPS; remove it or set true",
      );
    }
    if (/localhost|127\.0\.0\.1/.test(env.DATABASE_URL)) {
      problems.push(
        "DATABASE_URL points at localhost — set the production PostgreSQL URL",
      );
    }
    if (env.STORAGE_DRIVER === "local") {
      problems.push(
        "STORAGE_DRIVER=local loses uploads on redeploy — set STORAGE_DRIVER=s3 with the object-storage endpoint",
      );
    }
    if (env.DEMO_MODE) {
      if (
        !source.DEMO_USER_PASSWORD ||
        env.DEMO_USER_PASSWORD === "demo-streamforge"
      ) {
        problems.push(
          "DEMO_MODE=true in production requires an explicit non-default DEMO_USER_PASSWORD",
        );
      }
    }

    if (problems.length > 0) {
      throw new Error(
        `Refusing to boot in production:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
      );
    }
  }

  return {
    ...env,
    corsOrigins: env.CORS_ORIGIN.split(",")
      .map((o) => o.trim())
      .filter(Boolean),
    runWorkerInApi: env.RUN_WORKER_IN_API ?? false,
    s3ForcePathStyle: env.S3_FORCE_PATH_STYLE ?? true,
    cookieSecure: env.COOKIE_SECURE ?? env.NODE_ENV === "production",
    demoMode: env.DEMO_MODE ?? false,
  };
}
