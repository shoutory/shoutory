import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@shoutory/core/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "./fs-driver.js";
import { deletePrefix } from "./prefix.js";

let dir: string;
let storage: StorageDriver;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-prefix-"));
  storage = createFsDriver(dir);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const put = (key: string) => storage.put(key, new Blob([key]).stream() as ReadableStream<Uint8Array>, 1024);
const keysUnder = async (prefix: string) => (await storage.list(prefix, { limit: 1000 })).keys;

describe("deleting every object under a prefix", () => {
  it("lists, deletes and lists again until the prefix is empty, across more than one page", async () => {
    for (let n = 0; n < 25; n++) await put(`erase-a/${String(n).padStart(3, "0")}.bin`);
    await put("erase-b/kept.bin");
    expect(await deletePrefix(storage, "erase-a/", { pageSize: 10 })).toEqual({ complete: true });
    expect(await keysUnder("erase-a/")).toEqual([]);
    expect(await keysUnder("erase-b/")).toEqual(["erase-b/kept.bin"]);
  });

  it("stops at its bound with the work unfinished and a second run finishes it", async () => {
    for (let n = 0; n < 25; n++) await put(`erase-c/${String(n).padStart(3, "0")}.bin`);
    expect(await deletePrefix(storage, "erase-c/", { pageSize: 10, maxKeys: 12 })).toEqual({
      complete: false,
    });
    expect((await keysUnder("erase-c/")).length).toBeLessThan(25);
    expect(await deletePrefix(storage, "erase-c/", { pageSize: 10 })).toEqual({ complete: true });
    expect(await keysUnder("erase-c/")).toEqual([]);
  });

  it("answers complete for a prefix with nothing under it", async () => {
    expect(await deletePrefix(storage, "erase-none/")).toEqual({ complete: true });
  });
});
