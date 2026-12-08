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
