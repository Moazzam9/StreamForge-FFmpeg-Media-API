import { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl as s3GetSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  assertSafeKey,
  StorageNotFoundError,
  type StorageDriver,
} from "./driver.js";

export interface S3DriverOptions {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export class S3Driver implements StorageDriver {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly endpoint: string;

  constructor(options: S3DriverOptions) {
    this.bucket = options.bucket;
    this.endpoint = options.endpoint;
    this.client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
    });
  }

  async putObject(
    key: string,
    body: Buffer | Uint8Array,
    contentType = "application/octet-stream",
  ): Promise<void> {
    assertSafeKey(key);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async putStream(
    key: string,
    body: NodeJS.ReadableStream,
    contentType = "application/octet-stream",
  ): Promise<void> {
    assertSafeKey(key);
    // AWS SDK accepts any Readable; single PUT is capped at 5 GiB by S3.
    const payload =
      body instanceof Readable ? body : Readable.from(body as AsyncIterable<unknown>);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: payload,
        ContentType: contentType,
      }),
    );
  }

  async getObject(key: string): Promise<Buffer> {
    assertSafeKey(key);
    console.info(
      `[s3] GET s3://${this.bucket}/${key} via ${this.endpoint}`,
    );
    try {
      const res = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (!res.Body) throw new StorageNotFoundError(key);
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      console.info(
        `[s3] GET s3://${this.bucket}/${key} failed: ${(err as { name?: string }).name ?? err}`,
      );
      if ((err as { name?: string }).name === "NoSuchKey") {
        throw new StorageNotFoundError(key);
      }
      throw err;
    }
  }

  async getStream(
    key: string,
    range?: { start: number; end?: number },
  ): Promise<NodeJS.ReadableStream> {
    assertSafeKey(key);
    console.info(
      `[s3] GET s3://${this.bucket}/${key} via ${this.endpoint}` +
        (range ? ` (range ${range.start}-${range.end ?? "end"})` : ""),
    );
    let res;
    try {
      res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ...(range
            ? {
                Range: `bytes=${range.start}-${range.end ?? ""}`,
              }
            : {}),
        }),
      );
    } catch (err) {
      console.info(
        `[s3] GET s3://${this.bucket}/${key} failed: ${(err as { name?: string }).name ?? err}`,
      );
      if ((err as { name?: string }).name === "NoSuchKey") {
        throw new StorageNotFoundError(key);
      }
      throw err;
    }
    const body = res.Body as unknown;
    if (!body) throw new StorageNotFoundError(key);
    // Node SDK returns a Readable; web streams and SDK mock bodies need wrapping.
    if (body instanceof Readable) return body;
    const maybeWeb = body as { transformToWebStream?: () => unknown };
    if (typeof maybeWeb.transformToWebStream === "function") {
      return Readable.fromWeb(maybeWeb.transformToWebStream() as never);
    }
    const maybeBytes = body as { transformToByteArray?: () => Promise<Uint8Array> };
    if (typeof maybeBytes.transformToByteArray === "function") {
      return Readable.from([Buffer.from(await maybeBytes.transformToByteArray())]);
    }
    return Readable.from(body as AsyncIterable<unknown>);
  }

  async headObject(key: string): Promise<number | null> {
    assertSafeKey(key);
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return res.ContentLength ?? null;
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === "NotFound" || name === "NoSuchKey") return null;
      throw err;
    }
  }

  async getSignedUrl(key: string, expiresInSeconds: number): Promise<string> {
    assertSafeKey(key);
    return s3GetSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: expiresInSeconds },
    );
  }

  async deleteObject(key: string): Promise<void> {
    assertSafeKey(key);
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }
}
