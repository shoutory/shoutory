import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, withAdminClient } from "@shoutory/db/testing";
import { describe, expect, inject, it, vi } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { startListener } from "../../src/realtime/listener.js";

const testEnv = readTestEnv();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The pool takes its own error listener off a client the moment it acquires it, and the caller's code runs later: this
// holds the client back, as a loaded process does, and has the server end its connection in that time.
async function endFirstConnectionBeforeHandOver(url: string): Promise<{ undo: () => void }> {
  const probe = createAppPool(url, () => undefined);
  const proto = Object.getPrototypeOf(probe) as { connect: (...args: unknown[]) => Promise<unknown> };
  await probe.end();
  const connect = proto.connect;
  let ended = false;
  const spy = vi.spyOn(proto, "connect").mockImplementation(async function (this: unknown, ...args) {
    const client = (await connect.apply(this, args)) as { processID: number };
    if (!ended) {
      ended = true;
      await withAdminClient(testEnv, "postgres", (admin) =>
        admin.query("SELECT pg_terminate_backend($1)", [client.processID]),
      );
      await sleep(300);
    }
    return client;
  });
  return { undo: () => spy.mockRestore() };
}

describe("the event listener on a connection the server ends", () => {
  it("leaves nothing uncaught when the server ends the connection before the pool has handed it over", async () => {
    const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
    const uncaught: Error[] = [];
    const note = (error: Error): void => void uncaught.push(error);
    process.on("uncaughtException", note);
    const { undo } = await endFirstConnectionBeforeHandOver(db.url("app"));
    try {
      const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
      const listener = startListener(db.url("app"), () => undefined, logger);
      await sleep(800);
      await listener.close();
      expect(uncaught).toEqual([]);
    } finally {
      undo();
      process.off("uncaughtException", note);
      await db.drop();
    }
  });
});

describe("the event listener after its first connection failed", () => {
  it("connects again, which a wake after the first failure shows", async () => {
    const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
    const { undo } = await endFirstConnectionBeforeHandOver(db.url("app"));
    try {
      const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
      const wakes = vi.fn();
      const listener = startListener(db.url("app"), wakes, logger);
      try {
        await expect.poll(() => wakes.mock.calls.length, { timeout: 8_000 }).toBeGreaterThan(0);
      } finally {
        await listener.close();
      }
    } finally {
      undo();
      await db.drop();
    }
  }, 15_000);
});

describe("the event listener", () => {
  it("leaves no connection behind when it is closed before its first connection is made", async () => {
    const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
    try {
      const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
      const listener = startListener(db.url("app"), () => undefined, logger);
      await listener.close();
      const connections = () =>
        withAdminClient(testEnv, "postgres", async (admin) =>
          Number(
            (
              await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [
                db.name,
              ])
            ).rows[0].n,
          ),
        );
      await expect.poll(connections, { timeout: 3_000 }).toBe(0);
    } finally {
      await db.drop();
    }
  });
});
