import type { StorageDriver } from "@shoutory/core/storage";

const PAGE_SIZE = 1_000;
// One run deletes at most this many objects; the caller asks again while the answer is not complete.
const MAX_KEYS = 100_000;

/**
 * Deletes every object under a folder prefix: it lists a page, deletes it and lists again, so the objects it already
 * deleted never hide the ones behind them. Past `maxKeys` it stops with `complete: false`.
 */
export async function deletePrefix(
  storage: StorageDriver,
  prefix: string,
  options: { readonly pageSize?: number; readonly maxKeys?: number } = {},
): Promise<{ complete: boolean }> {
  const pageSize = options.pageSize ?? PAGE_SIZE;
  const maxKeys = options.maxKeys ?? MAX_KEYS;
  let deleted = 0;
  while (deleted < maxKeys) {
    const { keys } = await storage.list(prefix, { limit: Math.min(pageSize, maxKeys - deleted) });
    if (keys.length === 0) return { complete: true };
    for (const key of keys) await storage.delete(key);
    deleted += keys.length;
  }
  return { complete: (await storage.list(prefix, { limit: 1 })).keys.length === 0 };
}
