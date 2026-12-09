import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  assertSafeKey,
  InvalidStorageKeyError,
  StorageNotFoundError,
  type StorageDriver,
} from "./driver.js";

export interface LocalDriverOptions {
  rootDir: string;
}

export class LocalDriver implements StorageDriver {
  private readonly root: string;

  constructor(options: LocalDriverOptions) {
    this.root = resolve(options.rootDir);
  }

  private pathFor(key: string): string {
    assertSafeKey(key);
    const full = resolve(join(this.root, key));
    if (full !== this.root && !full.startsWith(this.root + sep)) {
      throw new InvalidStorageKeyError(key);
    }
    return full;
  }

  async putObject(
    key: string,
    body: Buffer | Uint8Array,
    _contentType?: string,
  ): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }

  async getObject(key: string): Promise<Buffer> {
    const path = this.pathFor(key);
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of createReadStream(path)) {
        chunks.push(chunk as Buffer);
      }
      return Buffer.concat(chunks);
    } catch {
      throw new StorageNotFoundError(key);
    }
  }

  async headObject(key: string): Promise<number | null> {
    const path = this.pathFor(key);
    try {
      const s = await stat(path);
      return s.isFile() ? s.size : null;
    } catch {
      return null;
    }
  }

  async getSignedUrl(key: string, expiresInSeconds: number): Promise<string> {
    // Local driver has no signing; return a stable local reference.
    // expiresInSeconds is accepted for interface parity.
    void expiresInSeconds;
    assertSafeKey(key);
    return `local://${key}`;
  }

  async deleteObject(key: string): Promise<void> {
    const path = this.pathFor(key);
    try {
      await unlink(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  /** Helper for streaming uploads. */
  async putStream(
    key: string,
    stream: NodeJS.ReadableStream,
    _contentType?: string,
  ): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    await pipeline(
      Readable.from(stream as AsyncIterable<unknown>),
      createWriteStream(path),
    );
  }

  async getStream(
    key: string,
    range?: { start: number; end?: number },
  ): Promise<NodeJS.ReadableStream> {
    const path = this.pathFor(key);
    try {
      const s = await stat(path);
      if (!s.isFile()) throw new StorageNotFoundError(key);
    } catch (err) {
      if (err instanceof StorageNotFoundError) throw err;
      throw new StorageNotFoundError(key);
    }
    return createReadStream(
      path,
      range ? { start: range.start, end: range.end } : {},
    );
  }

  createReadStreamFor(key: string): NodeJS.ReadableStream {
    return createReadStream(this.pathFor(key));
  }
}
