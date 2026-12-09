import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

// A job's fetch events share the lane with the events of other jobs: the claim gives one job at most two in flight and
// leaves the third waiting, while another job's event is not held back by it.
const env = readTestEnv();

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());
beforeEach(() => rows("DELETE FROM app.outbox"));
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params?: unknown[]) => admin(async (a) => (await a.query(sql, params)).rows);

// xid 1 lies below any visibility horizon, so a transaction another test file holds open cannot hold the rows back.
const plant = (job: string, rowNo: number, type = "import.fetch", xid = 1) =>
  rows(
    "INSERT INTO app.outbox (created_at, xid, type, payload) VALUES (now(), $3::text::xid8, $1, $2::jsonb)",
    [type, JSON.stringify({ job_id: job, row_no: rowNo }), String(xid)],
  );
const claim = async (types: string[] = ["import.fetch"], limit = 10) =>
  (await db.pool("worker").query("SELECT * FROM app.outbox_claim($2, $1::text[], NULL)", [types, limit]))
    .rows;
const rowsOf = (claimed: { payload: { job_id: string; row_no: number } }[], job: string) =>
  claimed.filter((event) => event.payload.job_id === job).map((event) => event.payload.row_no);

describe("outbox_claim and the fetch events of one job", () => {
  it("gives a job at most two in flight and the third once one of them ends", async () => {
    const [job, other] = [randomUUID(), randomUUID()];
    for (const rowNo of [1, 2, 3]) await plant(job, rowNo);
    await plant(other, 1);
    const first = await claim();
    expect(rowsOf(first, job)).toHaveLength(2);
    expect(rowsOf(first, other)).toHaveLength(1);
    expect(await claim()).toEqual([]);
    await rows("UPDATE app.outbox SET dispatched_at = now(), claimed_until = NULL WHERE id = $1", [
      first.find((event) => event.payload.job_id === job)?.id,
    ]);
    expect(rowsOf(await claim(), job)).toHaveLength(1);
  });

  it("with the lane's batch of one, a job's queued events never starve another job", async () => {
    const [busy, waiting] = [randomUUID(), randomUUID()];
    for (const rowNo of [1, 2, 3, 4, 5]) await plant(busy, rowNo, "import.fetch", rowNo);
    await plant(waiting, 1, "import.fetch", 6);
    const claimed = [];
    for (let at = 0; at < 3; at += 1) claimed.push(...(await claim(["import.fetch"], 1)));
    expect([rowsOf(claimed, busy).length, rowsOf(claimed, waiting)]).toEqual([2, [1]]);
  });

  it("leaves other event types alone: no cap on a claim that is not for the fetch lane", async () => {
    for (const rowNo of [1, 2, 3]) await plant("same-job", rowNo, "import.commit");
    expect(await claim(["import.commit"])).toHaveLength(3);
  });
});
