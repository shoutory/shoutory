import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@shoutory/core/storage";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLedgerDriver, createStorageDriver } from "./driver.js";

// Every path a sync was asked for, whether or not the system could carry it out.
const synced = vi.hoisted((): string[] => []);
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const open: typeof actual.open = async (path, ...how) => {
    const handle = await actual.open(path, ...how);
    const sync = handle.sync.bind(handle);
    handle.sync = () => {
      synced.push(String(path));
      return sync();
    };
    return handle;
  };
  return { ...actual, open };
});

let root: string;
let config: { driver: "fs"; dataDir: string; ledgerDir: string };
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "shoutory-sync-"));
  config = { driver: "fs", dataDir: root, ledgerDir: root };
});
afterAll(() => rm(root, { recursive: true, force: true }));
beforeEach(() => {
  synced.length = 0;
});

const put = (driver: StorageDriver, key: string, ifAbsent = false) =>
  driver.put(key, new Blob([key]).stream() as ReadableStream<Uint8Array>, 1024, { ifAbsent });

describe("an object written to the folder driver", () => {
  it.each([
    ["replacing", false],
    ["only if absent", true],
  ])("of the ledger is synced with its folders before the write answers (%s)", async (_how, ifAbsent) => {
    await put(createLedgerDriver(config), `ledger/${_how.replaceAll(" ", "-")}.json`, ifAbsent);
    expect(synced.filter((path) => path.endsWith(".tmp"))).toHaveLength(1);
    expect(synced).toEqual(expect.arrayContaining([join(root, "ledger"), root]));
  });

  it("of the media is not synced", async () => {
    await put(createStorageDriver(config), "media/one.bin");
    expect(synced).toEqual([]);
  });
});

const failing = (error: Error) =>
  new ReadableStream<Uint8Array>({
    pull: (controller) => controller.error(error),
  });
const system = (code: string) => Object.assign(new Error(`${code}: a text about /some/path`), { code });

describe("a write the folder driver cannot make", () => {
  it.each(["ENOSPC", "EIO", "EROFS"])("keeps the system's code %s and none of its text", async (code) => {
    const write = createStorageDriver(config).put("media/full.bin", failing(system(code)), 1024, {});
    const error = (await write.catch((caught: unknown) => caught)) as Error;
    expect(error).toMatchObject({ kind: "failed", cause: code });
    expect(`${error.message}\n${error.stack}`).not.toMatch(/some\/path|a text/);
  });
});
