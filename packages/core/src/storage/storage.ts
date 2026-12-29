export const MAX_KEY_BYTES = 1024;
export const MAX_KEY_SEGMENTS = 8;
const SEGMENT = /^[A-Za-z0-9._-]+$/;

export type StorageErrorKind =
  "invalid_key" | "outside_root" | "too_large" | "exists" | "unsupported" | "denied" | "failed";

// One word, as `ENOSPC` or `NoSuchBucket`: a text, a path or a host never passes.
const CODE = /^[A-Za-z][A-Za-z0-9_]{1,63}$/;
// The names a failure has when nothing named it.
const SAYS_NOTHING = new Set(["Error", "Unknown"]);

export class StorageError extends Error {
  /** `code` is the system's or the store's own name for the failure; it becomes the `cause`, for the log. */
  constructor(
    readonly kind: StorageErrorKind,
    code?: string,
  ) {
    const named = code !== undefined && !SAYS_NOTHING.has(code) && CODE.test(code);
    super(`storage refused the operation: ${kind}`, named ? { cause: code } : undefined);
    this.name = "StorageError";
  }
}

export function isStorageKey(key: string): boolean {
  if (key.length === 0 || key.length > MAX_KEY_BYTES) return false;
  const segments = key.split("/");
  return (
    segments.length <= MAX_KEY_SEGMENTS &&
    segments.every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..")
  );
}

export function storageKeySegments(key: string): string[] {
  if (!isStorageKey(key)) throw new StorageError("invalid_key");
  return key.split("/");
}

/** The most keys one `list` call returns. */
export const LIST_MAX = 1_000;

/** A listing is of a folder: the prefix ends with `/` and the rest is a valid key. */
export function checkListRequest(prefix: string, limit: number | undefined): void {
  if (!prefix.endsWith("/") || !isStorageKey(prefix.slice(0, -1))) throw new StorageError("invalid_key");
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX))
    throw new StorageError("invalid_key");
}

export function checkRange(range: { start: number; end: number }): void {
  const { start, end } = range;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start)
    throw new StorageError("invalid_key");
}

// A closed list, so a warning never carries text of the store.
export type StorageWarning =
  | "no_abort_rule"
  | "abort_rule_too_long"
  | "abort_rule_excludes_uploads"
  | "abort_rule_unreadable"
  | "conditional_write_ignored";

export interface StorageCheckInfo {
  readonly freeBytes: number | null;
  /** The size of the whole; absent or null where the storage cannot say. */
  readonly totalBytes?: number | null;
  readonly warnings?: readonly StorageWarning[];
}

export interface StorageList {
  readonly keys: string[];
  readonly next: string | null;
}

export interface StorageDriver {
  readonly name: "fs" | "s3";
  // Leaves nothing when the body passes `maxBytes`. With `ifAbsent` an existing object is kept and the write fails with
  // kind `exists`.
  put(
    key: string,
    body: ReadableStream<Uint8Array>,
    maxBytes: number,
    options?: { ifAbsent?: boolean },
  ): Promise<void>;
  get(key: string, range?: { start: number; end: number }): Promise<ReadableStream<Uint8Array> | null>;
  head(key: string): Promise<{ size: number; sha256?: string } | null>;
  /** The size alone, without reading the object; `head` may read all of it for its digest. */
  stat(key: string): Promise<{ size: number } | null>;
  delete(key: string): Promise<void>;
  /**
   * The keys under a folder prefix (`a/b/`) in key order, at most `limit` (default and bound 1,000) at a time. `next` is
   * the cursor for the following call, or null at the end. `after` starts the listing after that key, for a caller that
   * kept the last key it saw; it is not given together with `cursor`.
   */
  list(prefix: string, options?: { cursor?: string; after?: string; limit?: number }): Promise<StorageList>;
  check(): Promise<StorageCheckInfo>;
  close?(): void;
}

const LIST_PAGES = 100;

/** The listing of a folder one page of keys at a time, at most 100 pages, so a loop over a folder is bounded. */
export async function* listedPages(storage: StorageDriver, prefix: string): AsyncGenerator<string[]> {
  let cursor: string | undefined;
  for (let page = 0; page < LIST_PAGES; page++) {
    const listed = await storage.list(prefix, cursor === undefined ? {} : { cursor });
    yield listed.keys;
    if (listed.next === null) return;
    cursor = listed.next;
  }
}
