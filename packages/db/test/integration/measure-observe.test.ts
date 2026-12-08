import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
// @ts-expect-error the measurement modules are plain JavaScript with no declaration file
import { diff, lockGraph, snapshot } from "../../../../perf/measure/observe.mjs";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
  withDatabase,
} from "../../src/testing/template.js";

const env = readTestEnv();
let db: TestDatabase;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

const admin = () => new Client({ connectionString: withDatabase(env.adminUrl, db.name) });
const asAdmin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

interface Edge {
  waiterPid: number;
  blockerPid: number;
}

async function pidOf(client: Client): Promise<number> {
  return (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
}

// The wait shows up in pg_stat_activity once the second session blocks; the poll is bounded.
async function edgeOf(watcher: Client, waiter: number): Promise<Edge[]> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const edges: Edge[] = await lockGraph(watcher);
    if (edges.some((edge) => edge.waiterPid === waiter)) return edges;
    await delay(100);
  }
  throw new Error("the lock wait never showed in the graph");
}

describe("the database snapshots of a measurement phase", () => {
  it("count N inserted rows as an n_tup_ins delta of N for their table", async () => {
    await asAdmin((client) => client.query("CREATE TABLE public.measure_probe (id integer)"));
    const watcher = admin();
    await watcher.connect();
    try {
      const before = await snapshot(watcher);
      const writer = admin();
      await writer.connect();
      await writer.query("INSERT INTO public.measure_probe SELECT g FROM generate_series(1, 25) AS g");
      // A session flushes its counters when it ends, so the snapshot after it sees them.
      await writer.end();
      const after = await snapshot(watcher);
      expect(diff(before, after).tables["public.measure_probe"].n_tup_ins).toBe(25);
    } finally {
      await watcher.end();
    }
  });

  it("show two sessions on one row lock as one wait edge from the waiter to the holder", async () => {
    await asAdmin((client) =>
      client.query(
        "CREATE TABLE public.measure_lock (id integer PRIMARY KEY); INSERT INTO public.measure_lock VALUES (1)",
      ),
    );
    const [holder, waiter, watcher] = [admin(), admin(), admin()];
    await Promise.all([holder.connect(), waiter.connect(), watcher.connect()]);
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM public.measure_lock WHERE id = 1 FOR UPDATE");
      const [holderPid, waiterPid] = [await pidOf(holder), await pidOf(waiter)];
      const blocked = waiter.query("UPDATE public.measure_lock SET id = 1 WHERE id = 1");
      const edges = (await edgeOf(watcher, waiterPid)).filter((edge) => edge.blockerPid === holderPid);
      expect(edges).toEqual([expect.objectContaining({ waiterPid, blockerPid: holderPid })]);
      await holder.query("ROLLBACK");
      await blocked;
    } finally {
      await Promise.all([holder.end(), waiter.end(), watcher.end()]);
    }
  });
});
