import type { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());
beforeEach(() => rows("DELETE FROM app.outbox"));
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params?: unknown[]) => admin(async (a) => (await a.query(sql, params)).rows);
const worker = () => db.pool("worker");
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
// xid 1 lies below any visibility horizon, so a transaction another test file holds open cannot hold the rows back.
const plant = (n: number, type = "heartbeat.event") =>
  rows("INSERT INTO app.outbox (id, created_at, xid, type) VALUES ($1, now(), '1'::xid8, $2)", [id(n), type]);
const claim = async () => (await worker().query("SELECT * FROM app.outbox_claim(1)")).rows[0];
const beat = async (row: Record<string, unknown> | undefined, attempt: number) =>
  (
    await worker().query("SELECT app.outbox_heartbeat($1, $2, $3) AS kept", [
      row?.id,
      row?.created_at,
      attempt,
    ])
  ).rows[0]?.kept;
const lease = async () =>
  (await rows("SELECT claimed_until, attempts FROM app.outbox WHERE id = $1", [id(1)]))[0] as {
    claimed_until: Date | null;
    attempts: number;
  };
const nearLapse = () => rows("UPDATE app.outbox SET claimed_until = now() + interval '1 second'");

describe("outbox_heartbeat keeps only the live claim", () => {
  it("extends the live attempt's lease without a new attempt, and the stale mark still loses", async () => {
    await plant(1);
    const held = await claim();
    await nearLapse();
    expect(await beat(held, 1)).toBe(true);
    const after = await lease();
    expect(after.attempts).toBe(1);
    expect(after.claimed_until?.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(await claim()).toBeUndefined();
    const mark = (attempt: number) =>
      worker().query("SELECT app.outbox_mark($1, $2, $3) AS won", [held?.id, held?.created_at, attempt]);
    expect((await mark(0)).rows[0]).toEqual({ won: false });
    expect((await mark(1)).rows[0]).toEqual({ won: true });
  });

  it.each([
    ["a re-claimed row, from the attempt that lost it", "UPDATE app.outbox SET attempts = attempts + 1"],
    ["a lapsed lease nobody re-claimed", "UPDATE app.outbox SET claimed_until = now() - interval '1 second'"],
    ["a dispatched row", "UPDATE app.outbox SET dispatched_at = now(), claimed_until = NULL"],
  ])("refuses %s and leaves its lease as it was", async (_name, change) => {
    await plant(1);
    const held = await claim();
    await rows(change);
    const before = await lease();
    expect(await beat(held, 1)).toBe(false);
    expect(await lease()).toEqual(before);
  });
});

// The claim reads each type up to its batch with a lock, then keeps the batch of all of them: a row read and not kept
// stays locked until that claimer commits, and is free to the next claim after it.
describe("outbox_claim beside a claimer that has not committed", () => {
  const taken = async (client: { query: Pool["query"] }, limit: number, only: string[] | null) =>
    (await client.query("SELECT id FROM app.outbox_claim($1, $2)", [limit, only])).rows.map((row) =>
      Number((row.id as string).slice(-12)),
    );

  it.each([
    ["the lane of every type", null],
    ["a lane asked by its types", ["a.event", "b.event"]],
  ])(
    "%s passes over what the other one's reads locked, and nothing is claimed twice",
    async (_name, only) => {
      for (let n = 1; n <= 6; n += 1) await plant(n, n % 2 === 1 ? "a.event" : "b.event");
      const first = await worker().connect();
      try {
        await first.query("BEGIN");
        expect(await taken(first, 2, only)).toEqual([1, 2]);
        // Its read of each type locked two: 1 and 3, and 2 and 4.
        expect(await taken(worker(), 10, only)).toEqual([5, 6]);
        await first.query("COMMIT");
      } finally {
        await first.query("ROLLBACK");
        first.release();
      }
      expect(await taken(worker(), 10, only)).toEqual([3, 4]);
      expect(await taken(worker(), 10, only)).toEqual([]);
    },
  );
});

describe("outbox_claim's type filter", () => {
  const claimTypes = async (only: string[] | null, skip: string[] | null) =>
    (await worker().query("SELECT type FROM app.outbox_claim(10, $1, $2)", [only, skip])).rows
      .map((row) => row.type as string)
      .sort();

  it.each([
    ["an include list claims only its types", ["media.uploaded"], null, ["media.uploaded"]],
    ["an exclude list claims every other type", null, ["media.uploaded"], ["other.event"]],
    ["no list claims every type", null, null, ["media.uploaded", "other.event"]],
  ])("%s", async (_name, only, skip, claimed) => {
    await plant(1, "media.uploaded");
    await plant(2, "other.event");
    expect(await claimTypes(only, skip)).toEqual(claimed);
  });
});
