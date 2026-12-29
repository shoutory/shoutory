import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type Dirent, type Stats } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, rm, rmdir, stat, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  checkListRequest,
  checkRange,
  LIST_MAX,
  MAX_KEY_SEGMENTS,
  type StorageDriver,
  StorageError,
  type StorageList,
  storageKeySegments,
} from "@shoutory/core/storage";

const ABSENT = new Set(["ENOENT", "ENOTDIR"]);
const isAbsent = (error: unknown) => ABSENT.has((error as NodeJS.ErrnoException | null)?.code ?? "");

async function entry(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isAbsent(error)) return null;
    throw error;
  }
}

// A link anywhere on the way is refused, so a key cannot reach outside the root through one.
async function folderOf(root: string, folders: string[], create: boolean): Promise<string | null> {
  let path = root;
  for (const name of folders) {
    path = join(path, name);
    const found = await entry(path);
    if (found?.isSymbolicLink()) throw new StorageError("outside_root");
    if (!found) {
      if (!create) return null;
      await mkdir(path, { recursive: true });
    }
  }
  return path;
}

async function fileOf(root: string, key: string): Promise<string | null> {
  const folders = storageKeySegments(key);
  const name = folders.pop() as string;
  const folder = await folderOf(root, folders, false);
  if (folder === null) return null;
  const path = join(folder, name);
  const found = await entry(path);
  if (found?.isSymbolicLink()) throw new StorageError("outside_root");
  return found?.isFile() ? path : null;
}

function bounded(maxBytes: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      if (seen > maxBytes) done(new StorageError("too_large"));
      else done(null, chunk);
    },
  });
}

// No path and no system text reach the caller. `link` is how a write that must not replace is made, so a filesystem
// that cannot link (ENOTSUP, EXDEV) cannot hold originals.
function mapped(error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
  if (code === "EEXIST") return new StorageError("exists");
  if (code === "ENOTSUP" || code === "EXDEV") return new StorageError("unsupported", code);
  if (code === "EACCES" || code === "EPERM") return new StorageError("denied", code);
  return new StorageError("failed", code);
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapped(error);
  }
}

// What a system that cannot open or sync a folder answers, as Windows does.
const NO_FOLDER_SYNC = new Set(["EPERM", "EISDIR", "EACCES", "EINVAL"]);

// A file's bytes are synced through a handle that can write, a folder's names through one that reads.
async function sync(path: string, flags: "r" | "r+"): Promise<void> {
  const handle = await open(path, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// The folders from the object's up to the root: each holds the name of what is below it.
async function syncFolders(root: string, folders: string[]): Promise<void> {
  for (let depth = folders.length; depth >= 0; depth--) {
    try {
      await sync(join(root, ...folders.slice(0, depth)), "r");
    } catch (error) {
      if (!NO_FOLDER_SYNC.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

/** With `durable`, a write is done only once it would outlast a power cut. */
export function createFsDriver(root: string, how: { durable?: boolean } = {}): StorageDriver {
  return {
    name: "fs",
    put: (key, body, maxBytes, options) =>
      guarded(() => putFile(root, key, body, maxBytes, { ...options, ...how })),
    get: (key, range) => guarded(() => getFile(root, key, range)),
    head: (key) => guarded(() => headFile(root, key)),
    stat: (key) => guarded(() => statFile(root, key)),
    delete: (key) => guarded(() => deleteFile(root, key)),
    list: (prefix, options) => guarded(() => listFiles(root, prefix, options)),
    async check() {
      try {
        const stats = await statfs(root);
        return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize };
      } catch (error) {
        if (isAbsent(error)) return { freeBytes: null };
        throw error;
      }
    },
  };
}

async function putFile(
  root: string,
  key: string,
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  { ifAbsent, durable }: { ifAbsent?: boolean | undefined; durable?: boolean | undefined },
): Promise<void> {
  const folders = storageKeySegments(key);
  const name = folders.pop() as string;
  // The root is the operator's mount: a missing one fails here (ENOENT) instead of being created under it.
  await stat(root);
  const folder = (await folderOf(root, folders, true)) as string;
  const target = join(folder, name);
  if ((await entry(target))?.isSymbolicLink()) throw new StorageError("outside_root");
  // Written beside the target and renamed over it, so a reader never sees half an object. A write that must not
  // replace links it instead: `link` fails with EEXIST on every host, where `rename` replaces (or fails with EPERM on
  // Windows).
  const temp = join(folder, `.${name}.${randomUUID()}.tmp`);
  try {
    const source = Readable.fromWeb(body as NodeReadableStream<Uint8Array>);
    await pipeline(source, bounded(maxBytes), createWriteStream(temp, { flags: "wx" }));
    if (durable) await sync(temp, "r+");
    if (ifAbsent) await link(temp, target);
    else await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  // The object is stored; a temporary name that cannot be removed now is left for the sweeper and never fails the write.
  if (ifAbsent) await rm(temp, { force: true }).catch(() => undefined);
  if (durable) await syncFolders(root, folders);
}

async function getFile(
  root: string,
  key: string,
  range: { start: number; end: number } | undefined,
): Promise<ReadableStream<Uint8Array> | null> {
  if (range) checkRange(range);
  const path = await fileOf(root, key);
  return path === null ? null : (Readable.toWeb(createReadStream(path, range)) as ReadableStream<Uint8Array>);
}

async function statFile(root: string, key: string): Promise<{ size: number } | null> {
  const path = await fileOf(root, key);
  return path === null ? null : { size: (await stat(path)).size };
}

async function headFile(root: string, key: string): Promise<{ size: number; sha256: string } | null> {
  const path = await fileOf(root, key);
  if (path === null) return null;
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest("hex") };
}

// The first `limit` keys after `after` of the files under a folder, in key order, a link and a temporary name (a
// leading dot) left out. A folder counts as its name and a slash, so the order is that of the whole keys. It stops
// reading once it has `limit` keys and does not enter a folder that lies wholly before `after`.
async function filesAfter(
  folder: string,
  prefix: string,
  after: string | undefined,
  limit: number,
  depth = 0,
): Promise<string[]> {
  if (depth >= MAX_KEY_SEGMENTS) return [];
  const keys: string[] = [];
  for (const found of await orderedEntries(folder)) {
    if (keys.length >= limit) break;
    const key = `${prefix}${found.name}`;
    if (found.isFile()) {
      if (after === undefined || key > after) keys.push(key);
    } else if (found.isDirectory() && !endsBefore(`${key}/`, after)) {
      const inside = await filesAfter(
        join(folder, found.name),
        `${key}/`,
        after,
        limit - keys.length,
        depth + 1,
      );
      keys.push(...inside);
    }
  }
  return keys;
}

// A folder sorts as its name and a slash, the way the keys under it sort among its neighbours.
async function orderedEntries(folder: string) {
  const sortKey = (found: Dirent) => (found.isDirectory() ? `${found.name}/` : found.name);
  return (await readdir(folder, { withFileTypes: true }))
    .filter((found) => !found.name.startsWith(".") && !found.isSymbolicLink())
    .sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
}

// Every key under the folder sorts before the cursor, so the folder need not be read.
const endsBefore = (below: string, after: string | undefined): boolean =>
  after !== undefined && below < after && !after.startsWith(below);

async function listFiles(
  root: string,
  prefix: string,
  options: { cursor?: string; after?: string; limit?: number } | undefined,
): Promise<StorageList> {
  checkListRequest(prefix, options?.limit);
  const folder = await folderOf(root, prefix.slice(0, -1).split("/"), false);
  const limit = options?.limit ?? LIST_MAX;
  // One more than the page says whether another page follows. This driver's cursor is the last key of the page.
  const found =
    folder === null ? [] : await filesAfter(folder, prefix, options?.cursor ?? options?.after, limit + 1);
  const keys = found.slice(0, limit);
  return { keys, next: found.length > limit ? (keys[keys.length - 1] ?? null) : null };
}

async function deleteFile(root: string, key: string): Promise<void> {
  const path = await fileOf(root, key);
  if (path === null) return;
  await unlink(path);
  await removeEmptyFolders(root, storageKeySegments(key).slice(0, -1));
}

// Folders a delete leaves empty go, up to the first two segments of the key (the workspace's own folder), which stay.
async function removeEmptyFolders(root: string, folders: string[]): Promise<void> {
  for (let depth = folders.length; depth > 2; depth--) {
    try {
      await rmdir(join(root, ...folders.slice(0, depth)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY" || isAbsent(error)) return;
      throw error;
    }
  }
}
