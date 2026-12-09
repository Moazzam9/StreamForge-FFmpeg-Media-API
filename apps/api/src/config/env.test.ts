import { describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";

const BASE = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  DATABASE_URL_DIRECT: "postgres://u:p@localhost:5432/db",
  JWT_SECRET: "x".repeat(48),
};

describe("loadEnv", () => {
  it("parses a minimal valid env", () => {
    const env = loadEnv(BASE);
    expect(env.PORT).toBe(4000);
    expect(env.STORAGE_DRIVER).toBe("local");
    expect(env.runWorkerInApi).toBe(false);
    expect(env.corsOrigins).toEqual(["http://localhost:5173"]);
  });

  it("fails when DATABASE_URL is missing", () => {
    expect(() => loadEnv({ DATABASE_URL_DIRECT: BASE.DATABASE_URL_DIRECT })).toThrow(
      /DATABASE_URL/,
    );
  });

  it("fails on non-postgres URLs", () => {
    expect(() =>
      loadEnv({
        ...BASE,
        DATABASE_URL: "mysql://u:p@h/db",
      }),
    ).toThrow();
  });

  it("requires S3 settings when STORAGE_DRIVER=s3", () => {
    expect(() =>
      loadEnv({ ...BASE, STORAGE_DRIVER: "s3" }),
    ).toThrow(/S3_ENDPOINT/);
  });

  it("accepts full s3 config", () => {
    const env = loadEnv({
      ...BASE,
      STORAGE_DRIVER: "s3",
      S3_ENDPOINT: "http://localhost:9000",
      S3_ACCESS_KEY_ID: "minio",
      S3_SECRET_ACCESS_KEY: "miniosecret",
    });
    expect(env.STORAGE_DRIVER).toBe("s3");
    expect(env.s3ForcePathStyle).toBe(true);
  });

  it("applies upload defaults", () => {
    const env = loadEnv(BASE);
    expect(env.UPLOAD_MAX_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(env.UPLOAD_MAX_DURATION_SECONDS).toBe(4 * 60 * 60);
    expect(env.ALLOWED_VIDEO_CODECS).toContain("h264");
    expect(env.ALLOWED_VIDEO_CODECS).toContain("vp9");
  });

  it("parses custom upload limits and codec list", () => {
    const env = loadEnv({
      ...BASE,
      UPLOAD_MAX_BYTES: "1048576",
      UPLOAD_MAX_DURATION_SECONDS: "60",
      ALLOWED_VIDEO_CODECS: "H264, VP9 ,",
    });
    expect(env.UPLOAD_MAX_BYTES).toBe(1048576);
    expect(env.UPLOAD_MAX_DURATION_SECONDS).toBe(60);
    expect(env.ALLOWED_VIDEO_CODECS).toEqual(["h264", "vp9"]);
  });

  it("parses RUN_WORKER_IN_API and splits CORS origins", () => {
    const env = loadEnv({
      ...BASE,
      RUN_WORKER_IN_API: "true",
      CORS_ORIGIN: "http://a.test, https://b.test",
    });
    expect(env.runWorkerInApi).toBe(true);
    expect(env.corsOrigins).toEqual(["http://a.test", "https://b.test"]);
  });
});

describe("loadEnv production guards", () => {
  const PROD = {
    NODE_ENV: "production",
    DATABASE_URL: "postgres://u:p@ep-x.neon.tech/db?sslmode=require",
    DATABASE_URL_DIRECT: "postgres://u:p@ep-x.neon.tech/db?sslmode=require",
    JWT_SECRET: "a".repeat(48),
    CORS_ORIGIN: "https://streamforge.example.com",
    STORAGE_DRIVER: "s3",
    S3_ENDPOINT: "https://minio.internal:9000",
    S3_ACCESS_KEY_ID: "key",
    S3_SECRET_ACCESS_KEY: "secret",
  };

  it("accepts a fully-configured production env", () => {
    const env = loadEnv(PROD);
    expect(env.NODE_ENV).toBe("production");
    expect(env.cookieSecure).toBe(true); // secure cookies default on in prod
  });

  it("refuses localhost database URLs", () => {
    expect(() =>
      loadEnv({ ...PROD, DATABASE_URL: "postgres://u:p@localhost:5432/db" }),
    ).toThrow(/localhost/);
  });

  it("refuses STORAGE_DRIVER=local (ephemeral filesystem)", () => {
    expect(() =>
      loadEnv({
        ...PROD,
        STORAGE_DRIVER: "local",
        S3_ENDPOINT: undefined,
        S3_ACCESS_KEY_ID: undefined,
        S3_SECRET_ACCESS_KEY: undefined,
      }),
    ).toThrow(/STORAGE_DRIVER=local/);
  });

  it("refuses the default CORS origin", () => {
    expect(() =>
      loadEnv({ ...PROD, CORS_ORIGIN: "http://localhost:5173" }),
    ).toThrow(/CORS_ORIGIN/);
    expect(() => loadEnv({ ...PROD, CORS_ORIGIN: undefined })).toThrow(
      /CORS_ORIGIN/,
    );
  });

  it("refuses placeholder JWT secrets", () => {
    for (const bad of [
      "change-me-change-me-change-me-1234",
      "dev-secret-dev-secret-dev-secret",
      "your-jwt-secret-here-replace-me-please",
    ]) {
      expect(() => loadEnv({ ...PROD, JWT_SECRET: bad })).toThrow(/JWT_SECRET/);
    }
  });

  it("refuses COOKIE_SECURE=false in production", () => {
    expect(() =>
      loadEnv({ ...PROD, COOKIE_SECURE: "false" }),
    ).toThrow(/COOKIE_SECURE/);
  });

  it("refuses DEMO_MODE with the default demo password", () => {
    expect(() =>
      loadEnv({ ...PROD, DEMO_MODE: "true" }),
    ).toThrow(/DEMO_USER_PASSWORD/);
    expect(() =>
      loadEnv({
        ...PROD,
        DEMO_MODE: "true",
        DEMO_USER_PASSWORD: "demo-streamforge",
      }),
    ).toThrow(/DEMO_USER_PASSWORD/);
    // Explicit strong password is fine.
    expect(() =>
      loadEnv({
        ...PROD,
        DEMO_MODE: "true",
        DEMO_USER_PASSWORD: "a-totally-unique-passphrase",
      }),
    ).not.toThrow();
  });
});
