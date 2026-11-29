import { WORKER_POOL_MAX } from "@shoutory/db/pool";
import { builtInManifests } from "@shoutory/provider-registry";
import { describe, expect, it } from "vitest";

// A publish loop can hold two connections at once: the turn's transaction and the lease heartbeat's own.
const CONNECTIONS_PER_LOOP = 2;
// Every other job or relay of a worker that takes a connection from the worker pool, with how many it holds at once.
// Add an entry here when a new one does.
const OTHER_POOL_USERS = {
  "outbox relay": 1,
  "mail sender": 1,
  "worker heartbeat": 1,
  "ledger tick": 1,
  "ledger reconcile": 1,
  "queue jobs (media, credentials, challenges, purges)": 1,
};

describe("the worker's database pool", () => {
  it("two connections per registered publish loop plus the other pool users fit the worker pool maximum", () => {
    const loops = (builtInManifests as readonly { concurrency: number }[]).reduce(
      (sum, manifest) => sum + manifest.concurrency,
      0,
    );
    const others = Object.values(OTHER_POOL_USERS).reduce((sum, held) => sum + held, 0);
    expect(loops * CONNECTIONS_PER_LOOP + others).toBeLessThanOrEqual(WORKER_POOL_MAX);
  });
});
