import { Readable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { LocalDriver } from "./local.js";
import { S3Driver } from "./s3.js";
import { runStorageContract } from "./contract.js";

// ── Local driver contract ────────────────────────────────────────────────────

let localDir: string;

beforeAll(async () => {
  localDir = await mkdtemp(join(tmpdir(), "sf-contract-local-"));
});

afterAll(async () => {
  await rm(localDir, { recursive: true, force: true });
});

runStorageContract("LocalDriver", () => new LocalDriver({ rootDir: localDir }));

// ── S3 driver contract (mocked S3 API) ──────────────────────────────────────

const s3Mock = mockClient(S3Client);
const objects = new Map<string, { body: Buffer; contentType?: string }>();

function s3Key(input: { Key?: string }): string {
  return input.Key ?? "";
}

beforeAll(() => {
  s3Mock.reset();

  s3Mock.on(PutObjectCommand).callsFake(async (input) => {
    const body = input.Body as unknown;
    let buf: Buffer;
    if (Buffer.isBuffer(body)) {
      buf = body;
    } else if (body instanceof Uint8Array) {
      buf = Buffer.from(body);
    } else if (typeof body === "string") {
      buf = Buffer.from(body);
    } else if (body instanceof Readable) {
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(chunk as Buffer);
      buf = Buffer.concat(chunks);
    } else {
      buf = Buffer.alloc(0);
    }
    objects.set(s3Key(input), {
      body: buf,
      ...(input.ContentType ? { contentType: input.ContentType } : {}),
    });
    return {};
  });

  s3Mock.on(GetObjectCommand).callsFake((input) => {
    const obj = objects.get(s3Key(input));
    if (!obj) {
      const err = new Error("The specified key does not exist.");
      err.name = "NoSuchKey";
      throw err;
    }
    return {
      Body: {
        transformToByteArray: async () => new Uint8Array(obj.body),
      },
    } as never;
  });

  s3Mock.on(HeadObjectCommand).callsFake((input) => {
    const obj = objects.get(s3Key(input));
    if (!obj) {
      const err = new Error("Not Found");
      err.name = "NotFound";
      throw err;
    }
    return { ContentLength: obj.body.length };
  });

  s3Mock.on(DeleteObjectCommand).callsFake((input) => {
    objects.delete(s3Key(input));
    return {};
  });
});

afterAll(() => {
  s3Mock.restore();
});

runStorageContract("S3Driver (mocked)", () =>
  new S3Driver({
    endpoint: "http://localhost:9000",
    region: "us-east-1",
    bucket: "streamforge-test",
    accessKeyId: "test",
    secretAccessKey: "test",
    forcePathStyle: true,
  }),
);

describe("S3Driver mock sanity", () => {
  it("presigned URL contains bucket, key and signature params", async () => {
    const d = new S3Driver({
      endpoint: "http://localhost:9000",
      region: "us-east-1",
      bucket: "streamforge-test",
      accessKeyId: "test",
      secretAccessKey: "test",
      forcePathStyle: true,
    });
    const url = new URL(await d.getSignedUrl("a/b.mp4", 60));
    expect(url.pathname).toContain("streamforge-test");
    expect(url.pathname).toContain("a/b.mp4");
    expect(url.searchParams.get("X-Amz-Signature")).toBeTruthy();
  });
});
