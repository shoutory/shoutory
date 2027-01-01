import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, LEDGER } from "../support/approval-db.js";
import { coverWorkspace, freshWorkspace, plantPost, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import { openTx } from "../support/race.js";

// "Publish now" waits for its Undo: admission passes over its targets for a moment, and the wake-up of that moment
// and the person's Undo may then arrive together. Nothing may be sent after an Undo, and nothing twice.
const t = approvalDb();
const PUBLISH_NOW = "SELECT * FROM app.post_publish_now($1, $2, NULL, $3, $4)";
const UNSCHEDULE = "SELECT app.post_unschedule($1, $2, $3::uuid[])";
const ADMIT = "SELECT * FROM app.admit_due_targets(500, $1::jsonb)";
const ROUNDS = 20;

interface Sent {
  ws: string;
  post: string;
  variant: string;
}

async function draft(): Promise<Sent & { version: string }> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const planted = await plantPost(client, ws, { state: "draft" });
    return { ws, post: planted.post, version: planted.version, variant: planted.variants[0] as string };
  });
}

async function publishedNow(): Promise<Sent> {
  const made = await draft();
  const params = [made.ws, made.post, made.version, false];
  expect((await t.exec(seat(U.editor, made.ws), PUBLISH_NOW, params)).error).toBeUndefined();
  return made;
}

const holdOf = async (sent: Sent) =>
  (
    await t.rows(
      `SELECT schedule_state, extract(epoch FROM admit_skip_until - clock_timestamp())::float8 AS seconds
         FROM app.post_variants WHERE id = $1`,
      [sent.variant],
    )
  )[0] as { schedule_state: string; seconds: number | null };
const waitingEvents = (sent: Sent) =>
  t.rows(
    `SELECT o.payload ->> 'post_id' AS post_id, (o.payload ->> 'due')::timestamptz = v.admit_skip_until AS due_matches
       FROM app.outbox AS o JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id
       WHERE o.workspace_id = $1 AND o.type = 'post.send_waiting'`,
    [sent.ws],
  );
const operationsOf = async (sent: Sent) =>
  (await t.rows("SELECT state FROM app.operations WHERE variant_id = $1", [sent.variant])).map(
    (row) => row.state as string,
  );
// The Undo's own moment has passed: the wake-up may take the target from here on.
const lapse = (sent: Sent) =>
  t.rows("UPDATE app.post_variants SET admit_skip_until = clock_timestamp() WHERE id = $1", [sent.variant]);

const undoTx = (sent: Sent) => openTx(t.pool("app"), seat(U.editor, sent.ws));
const wakeTx = () => openTx(t.pool("worker"), LEDGER);
const undo = (client: PoolClient, sent: Sent) =>
  client.query(UNSCHEDULE, [sent.ws, sent.post, [sent.variant]]);
const wake = (client: PoolClient) => client.query(ADMIT, [FACTS]);

// Runs `first` and holds its transaction open while `second` starts: the second either finishes beside it or is seen
// waiting on its lock, and only then does the first commit. Answers what the second was refused with, if it was.
async function overlapped(
  [first, runFirst]: [PoolClient, (client: PoolClient) => Promise<unknown>],
  [second, runSecond]: [PoolClient, (client: PoolClient) => Promise<unknown>],
): Promise<{ code?: string; message?: string } | undefined> {
  try {
    const pid = (await second.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    await runFirst(first);
    let settled = false;
    const pending = runSecond(second).then(
      () => undefined,
      (error: { code?: string; message?: string }) => error,
    );
    void pending.then(() => {
      settled = true;
    });
    for (let tries = 0; tries < 400 && !settled; tries++) {
      if ((await t.rows("SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted", [pid])).length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await first.query("COMMIT");
    const refused = await pending;
    await second.query(refused ? "ROLLBACK" : "COMMIT");
    return refused;
  } finally {
    first.release();
    second.release();
  }
}

describe("publish now", () => {
  it("keeps its targets from admission for six seconds and says when in the outbox", async () => {
    const sent = await publishedNow();
    await t.admit();
    expect(await operationsOf(sent)).toEqual([]);
    const hold = await holdOf(sent);
    expect(hold.schedule_state).toBe("scheduled");
    expect(hold.seconds).toBeGreaterThan(4);
    expect(hold.seconds).toBeLessThanOrEqual(6);
    expect(await waitingEvents(sent)).toEqual([{ post_id: sent.post, due_matches: true }]);
    await lapse(sent);
    await t.admit();
    expect(await operationsOf(sent)).toEqual(["pending"]);
  });

  it("holds nothing and says nothing where the post waits for approval", async () => {
    const made = await draft();
    await t.admin((client) => coverWorkspace(client, made.ws));
    const params = [made.ws, made.post, made.version, true];
    expect((await t.exec(seat(U.editor, made.ws), PUBLISH_NOW, params)).error).toBeUndefined();
    const sent: Sent = made;
    expect(await holdOf(sent)).toMatchObject({ schedule_state: "needs_approval", seconds: null });
    expect(await waitingEvents(sent)).toEqual([]);
  });
});

describe("the Undo of publish now against its wake-up", () => {
  const rounds = async (round: () => Promise<unknown>) => {
    const seen = new Set<string>();
    for (let n = 0; n < ROUNDS; n++) seen.add(JSON.stringify(await round()));
    return [...seen].map((one) => JSON.parse(one) as unknown);
  };

  it("cancels the send where the wake-up came first", async () => {
    const outcomes = await rounds(async () => {
      const sent = await publishedNow();
      await lapse(sent);
      const refused = await overlapped(
        [await wakeTx(), wake],
        [await undoTx(sent), (client) => undo(client, sent)],
      );
      return [refused?.message, await operationsOf(sent), (await holdOf(sent)).schedule_state];
    });
    expect(outcomes).toEqual([[null, ["cancelled"], "draft"]]);
  }, 60_000);

  it("leaves nothing to send where the Undo came first", async () => {
    const outcomes = await rounds(async () => {
      const sent = await publishedNow();
      await lapse(sent);
      const refused = await overlapped(
        [await undoTx(sent), (client) => undo(client, sent)],
        [await wakeTx(), wake],
      );
      await t.admit();
      return [refused?.message, await operationsOf(sent), (await holdOf(sent)).schedule_state];
    });
    expect(outcomes).toEqual([[null, [], "draft"]]);
  }, 60_000);

  it("makes one send where two wake-ups come together, the queue's and the tick's", async () => {
    const outcomes = await rounds(async () => {
      const sent = await publishedNow();
      await lapse(sent);
      const refused = await overlapped([await wakeTx(), wake], [await wakeTx(), wake]);
      return [refused?.message, await operationsOf(sent)];
    });
    expect(outcomes).toEqual([[null, ["pending"]]]);
  }, 60_000);
});
