import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalDriver } from "./local.js";
import {
  InvalidStorageKeyError,
  StorageNotFoundError,
  assertSafeKey,
} from "./driver.js";

let dir: string;
let driver: LocalDriver;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "sf-storage-test-"));
  driver = new LocalDriver({ rootDir: dir });
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("assertSafeKey", () => {
  it.each([
    "",
    "/abs/path",
    "../escape",
    "a/../../b",
    "a\\b",
    "C:/win",
    "key\0null",
  ])("rejects %j", (key) => {
    expect(() => assertSafeKey(key)).toThrow(InvalidStorageKeyError);
  });

  it.each(["inputs/a.mp4", "jobs/abc/out/index.m3u8", "a.b/c-d_e"])(
    "accepts %j",
    (key) => {
      expect(() => assertSafeKey(key)).not.toThrow();
    },
  );
});

describe("LocalDriver", () => {
  it("put/get/head/delete roundtrip", async () => {
    const key = "inputs/test.bin";
    await driver.putObject(key, Buffer.from("hello"), "application/octet-stream");
    expect(await driver.headObject(key)).toBe(5);
    expect((await driver.getObject(key)).toString()).toBe("hello");
    await driver.deleteObject(key);
    expect(await driver.headObject(key)).toBeNull();
    await expect(driver.getObject(key)).rejects.toBeInstanceOf(
      StorageNotFoundError,
    );
  });

  it("blocks path traversal escapes", async () => {
    await expect(
      driver.putObject("../evil.txt", Buffer.from("x")),
    ).rejects.toBeInstanceOf(InvalidStorageKeyError);
  });
});
