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

    it("headObject returns null and getObject throws for missing keys", async () => {
      const d = await makeDriver();
      const key = `contract/${label}/missing-${Date.now()}.bin`;
      expect(await d.headObject(key)).toBeNull();
      await expect(d.getObject(key)).rejects.toBeInstanceOf(StorageNotFoundError);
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
