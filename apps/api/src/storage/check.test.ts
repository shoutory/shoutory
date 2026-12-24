import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@shoutory/core/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkStorage } from "./check.js";
import { createFsDriver } from "./fs-driver.js";

let dir: string;
let real: StorageDriver;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-storage-check-"));
  real = createFsDriver(dir);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const fails = async () => {
  throw new Error("planted failure naming /some/secret/path");
};
const hangs = () => new Promise<never>(() => undefined);
const answers = async () => undefined;
const other = async () => new Blob(["not the probe bytes"]).stream();

// One component of a real driver misbehaves per row; the rest still works. Only the row that waits for the limit
// shortens it: a short limit on the other rows raced the real filesystem under load and answered `timeout`.
type Row = [string, Partial<StorageDriver>, boolean, boolean, string, { timeoutMs?: number }];
const ROWS: Row[] = [
  ["the write fails", { put: fails }, false, false, "write_failed", {}],
  ["the read fails", { get: fails }, true, false, "read_failed", {}],
  ["the read returns other bytes", { get: other }, true, false, "read_failed", {}],
  ["the object is missing when read back", { get: async () => null }, true, false, "read_failed", {}],
  ["the delete fails", { delete: fails }, true, true, "delete_failed", {}],
  // Only the read can reach the short limit: write and delete answer at once without the disk, so a slow disk
  // cannot make this row time out anywhere else (the limit is not lengthened and nothing is retried).
  [
    "the read never answers",
    { put: answers, get: hangs, delete: answers },
    true,
    false,
    "timeout",
    { timeoutMs: 100 },
  ],
];

describe("storage check: the warnings of the driver", () => {
  const warned = { check: async () => ({ freeBytes: null, warnings: ["no_abort_rule" as const] }) };

  it.each([
    ["are copied into the answer when the probe passes", {}, ["no_abort_rule"]],
    ["are dropped when the probe fails, so a missing bucket adds no noise", { put: fails }, []],
  ])("%s", async (_name, broken, warnings) => {
    expect((await checkStorage({ ...real, ...warned, ...broken })).warnings).toEqual(warnings);
  });

  it("are an empty list for a driver that has none", async () => {
    expect((await checkStorage(real)).warnings).toEqual([]);
  });

  it("say that the store wrote over an object it was told not to replace", async () => {
    const overwrites: StorageDriver["put"] = (key, body, maxBytes) => real.put(key, body, maxBytes);
    const answer = await checkStorage({ ...real, put: overwrites });
    expect(answer).toMatchObject({ failure: null, warnings: ["conditional_write_ignored"] });
  });
});

describe("storage check: a failing probe is a class, never error text", () => {
  it.each(ROWS)("%s", async (_name, broken, writable, readable, failure, options) => {
    const driver = { ...real, ...broken };
    const answer = await checkStorage(driver, options);
    expect(answer).toMatchObject({ driver: "fs", writable, readable, failure });
    expect(JSON.stringify(answer)).not.toContain("secret");
  });
});
