import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  InvalidStorageKeyError,
  StorageNotFoundError,
  type StorageDriver,
} from "./driver.js";

/**
 * Shared storage contract — every StorageDriver implementation must pass
 * this exact suite. Called once per driver in drivers.contract.test.ts.
 */
export function runStorageContract(
  label: string,
  makeDriver: () => Promise<StorageDriver> | StorageDriver,
): void {
  describe(`${label} — storage contract`, () => {
    it("putObject → getObject → headObject → deleteObject roundtrip", async () => {
      const d = await makeDriver();
      const key = `contract/${label.toLowerCase().replace(/\s+/g, "-")}/roundtrip.bin`;
      const payload = Buffer.from(`payload-${label}-${Date.now()}`);

      await d.putObject(key, payload, "application/octet-stream");
      expect(await d.headObject(key)).toBe(payload.length);
      expect(await d.getObject(key)).toEqual(payload);

      await d.deleteObject(key);
      expect(await d.headObject(key)).toBeNull();
      await expect(d.getObject(key)).rejects.toBeInstanceOf(StorageNotFoundError);
    });

    it("putStream → getObject roundtrip without buffering", async () => {
      const d = await makeDriver();
      const key = `contract/${label.toLowerCase().replace(/\s+/g, "-")}/stream-${Date.now()}.bin`;
      const payload = Buffer.alloc(256 * 1024, 7); // 256 KiB streamed in chunks
      async function* chunks(): AsyncGenerator<Uint8Array> {
        for (let i = 0; i < payload.length; i += 8192) {
          yield payload.subarray(i, i + 8192);
        }
      }
      await d.putStream(key, Readable.from(chunks()));
      expect(await d.headObject(key)).toBe(payload.length);
      const stored = await d.getObject(key);
      expect(stored.length).toBe(payload.length);
      expect(stored.equals(payload)).toBe(true);
      await d.deleteObject(key);
    });

    it("getStream returns the same bytes as getObject", async () => {
      const d = await makeDriver();
      const key = `contract/${label.toLowerCase().replace(/\s+/g, "-")}/getstream-${Date.now()}.bin`;
      const payload = Buffer.alloc(128 * 1024, 42);
      await d.putObject(key, payload);

      const stream = await d.getStream(key);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).equals(payload)).toBe(true);
      await d.deleteObject(key);
    });

    it("headObject returns null and getObject throws for missing keys", async () => {
      const d = await makeDriver();
      const key = `contract/${label}/missing-${Date.now()}.bin`;
      expect(await d.headObject(key)).toBeNull();
      await expect(d.getObject(key)).rejects.toBeInstanceOf(StorageNotFoundError);
      await expect(d.getStream(key)).rejects.toBeInstanceOf(StorageNotFoundError);
    });

    it("deleteObject on a missing key does not throw", async () => {
      const d = await makeDriver();
      await expect(
        d.deleteObject(`contract/${label}/never-existed-${Date.now()}`),
      ).resolves.toBeUndefined();
    });

    it("getSignedUrl returns a non-empty URL string", async () => {
      const d = await makeDriver();
      const url = await d.getSignedUrl(
        `contract/${label}/signed-${Date.now()}.bin`,
        300,
      );
      expect(typeof url).toBe("string");
      expect(url.length).toBeGreaterThan(0);
    });

    it.each(["../escape", "/abs", "a\\b", "bad\0key"])(
      "rejects unsafe key %j on putObject",
      async (key) => {
        const d = await makeDriver();
        await expect(d.putObject(key, Buffer.from("x"))).rejects.toBeInstanceOf(
          InvalidStorageKeyError,
        );
      },
    );

    it("supports keys with nested paths and special-but-safe chars", async () => {
      const d = await makeDriver();
      const key = `contract/${label}/nested/dir-v2/file name (1).mp4`;
      await d.putObject(key, Buffer.from("nested"));
      expect((await d.getObject(key)).toString()).toBe("nested");
      await d.deleteObject(key);
    });
  });
}
