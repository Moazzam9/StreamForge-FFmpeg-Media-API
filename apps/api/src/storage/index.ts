import type { Env } from "../config/env.js";
import type { StorageDriver } from "./driver.js";
import { LocalDriver } from "./local.js";
import { S3Driver } from "./s3.js";

export function createStorageDriver(env: Env): StorageDriver {
  if (env.STORAGE_DRIVER === "s3") {
    // env validation guarantees these are present for s3
    return new S3Driver({
      endpoint: env.S3_ENDPOINT!,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID!,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
      forcePathStyle: env.s3ForcePathStyle,
    });
  }
  return new LocalDriver({ rootDir: env.STORAGE_LOCAL_DIR });
}
