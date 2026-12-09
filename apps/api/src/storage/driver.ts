export interface StorageDriver {
  /** Store an object. `key` must be a safe relative key (no traversal). */
  putObject(key: string, body: Buffer | Uint8Array, contentType?: string): Promise<void>;
  /** Store an object from a stream without buffering it in memory. */
  putStream(
    key: string,
    body: NodeJS.ReadableStream,
    contentType?: string,
  ): Promise<void>;
  /** Fetch an object as a Buffer. Throws StorageNotFoundError if missing. */
  getObject(key: string): Promise<Buffer>;
  /** Fetch an object as a stream (for large files — never buffers fully).
   *  `range` requests an inclusive byte range [start, end] (end optional). */
  getStream(
    key: string,
    range?: { start: number; end?: number },
  ): Promise<NodeJS.ReadableStream>;
  /** Object size in bytes, or null if missing. */
  headObject(key: string): Promise<number | null>;
  /** Presigned GET URL valid for `expiresInSeconds`. */
  getSignedUrl(key: string, expiresInSeconds: number): Promise<string>;
  /** Delete an object (no-op if missing). */
  deleteObject(key: string): Promise<void>;
}

export class StorageNotFoundError extends Error {
  constructor(key: string) {
    super(`Storage object not found: ${key}`);
    this.name = "StorageNotFoundError";
  }
}

export class InvalidStorageKeyError extends Error {
  constructor(key: string) {
    super(`Invalid storage key: ${key}`);
    this.name = "InvalidStorageKeyError";
  }
}

/** Reject keys that could escape the storage root. */
export function assertSafeKey(key: string): void {
  if (
    key.length === 0 ||
    key.length > 1024 ||
    key.startsWith("/") ||
    key.includes("..") ||
    key.includes("\\") ||
    /^[a-zA-Z]:/.test(key) ||
    key.includes("\0")
  ) {
    throw new InvalidStorageKeyError(key);
  }
}
