import type { StorageDriver } from "@shoutory/core/storage";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";

// What the module mocks of the restore files read. A mock factory is loaded before the file's own imports, so nothing
// here may import the product's process.

export const provider = { url: "" };

/** The one provider whose queues the test template installs, pointed at the simulator. */
export const fixtureProviders = () => ({
  builtInManifests: [fixtureManifest],
  createBuiltInAdapters: () => ({ fixture: createFixtureAdapter({ baseUrl: provider.url }) }),
});

type Fault = "unreadable" | "put_fails";

/** What the ledger store does with the marks; every other object is written and read as usual. */
export const marksFault: { now: Fault | undefined; refused: number; reads: number } = {
  now: undefined,
  refused: 0,
  reads: 0,
};

const isMark = (key: string): boolean => key.startsWith("marks");
function refuse(): Promise<never> {
  marksFault.refused += 1;
  return Promise.reject(new Error("the store did not answer"));
}

/** The key of every object read, so a row can say that one was not read at all. */
export const objectReads: string[] = [];

export function faultyStorage(real: StorageDriver): StorageDriver {
  const unreadable = (key: string) => marksFault.now === "unreadable" && isMark(key);
  return {
    ...real,
    get: (key, range) => {
      objectReads.push(key);
      return unreadable(key) ? refuse() : real.get(key, range);
    },
    head: (key) => (unreadable(key) ? refuse() : real.head(key)),
    list: (prefix, options) => {
      if (isMark(prefix)) marksFault.reads += 1;
      return unreadable(prefix) ? refuse() : real.list(prefix, options);
    },
    put: (key, body, maxBytes, options) =>
      marksFault.now !== undefined && isMark(key) ? refuse() : real.put(key, body, maxBytes, options),
  };
}

/** The pools a worker process made, so a row can ask one for a new connection after the database was swapped. */
export const workerPools: { query(sql: string): Promise<unknown> }[] = [];
