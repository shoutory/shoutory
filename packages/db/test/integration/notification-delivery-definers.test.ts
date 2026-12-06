import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, LEDGER } from "../support/approval-db.js";
import { freshWorkspace } from "../support/approval-seed.js";

// The definers of a chat delivery: what the claim takes, when a delivery is tried again, how long a rate limit waits, and
// what counts toward the five failures of a target. Each row plants the rows it needs; no worker runs.
const t = approvalDb();

async function target(ws: string, failures = 0): Promise<string> {
  const id = randomUUID();
  await t.admin((client) =>
    client.query(
      `INSERT INTO app.notification_targets (id, workspace_id, kind, name, event_groups, secret_format_version,
         secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag,
         secret_wrapped_dek, consecutive_failures)
       VALUES ($1, $2, 'slack', 'n', ARRAY['post_failed'], 1, 'k', '\\x01', '\\x01', '\\x01', '\\x01', '\\x01', '\\x01', $3)`,
      [id, ws, failures],
    ),
  );
  return id;
}

async function delivery(ws: string, targetId: string, change: Record<string, string | number> = {}) {
  const id = randomUUID();
  const row = { state: "pending", attempts: 0, claimed_until: "NULL", ...change };
  await t.admin((client) =>
    client.query(
      `INSERT INTO app.notification_deliveries (id, workspace_id, target_id, source_outbox_id, kind, subject_id, level,
         state, attempts, claimed_until)
       VALUES ($1, $2, $3, gen_random_uuid(), 'operation_failed', gen_random_uuid(), 'failed', $4, $5,
         ${row.claimed_until === "NULL" ? "NULL" : "now() + ($6 || ' seconds')::interval"})`,
      row.claimed_until === "NULL"
        ? [id, ws, targetId, row.state, row.attempts]
        : [id, ws, targetId, row.state, row.attempts, row.claimed_until],
    ),
  );
  return id;
}
const claim = () =>
  t.exec(LEDGER, "SELECT id, target_id FROM app.notification_delivery_claim(50)", [], "worker");
const mark = (
  id: string,
  attempt: number,
  outcome: string,
  cause: string | null = null,
  wait: number | null = null,
) =>
  t.exec(
    LEDGER,
    "SELECT app.notification_delivery_mark($1, $2, $3, $4, $5) AS ok",
    [id, attempt, outcome, cause, wait],
    "worker",
  );
const rowOf = async (id: string) =>
  (
    await t.rows(
      `SELECT state, attempts, last_error_code, extract(epoch FROM next_attempt_at - now())::int AS wait
       FROM app.notification_deliveries WHERE id = $1`,
      [id],
    )
  )[0] as { state: string; attempts: number; last_error_code: string | null; wait: number };
const failuresOf = async (id: string) =>
  (await t.rows("SELECT consecutive_failures AS n FROM app.notification_targets WHERE id = $1", [id]))[0]?.n;
const sending = (id: string, attempts: number) =>
  t.admin((client) =>
    client.query(
      "UPDATE app.notification_deliveries SET state = 'sending', attempts = $2, claimed_until = now() + interval '1 minute' WHERE id = $1",
      [id, attempts],
    ),
  );

describe("what the claim takes", () => {
  it("leaves a target that has a delivery on the way alone, and still takes the other targets", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const busy = await target(ws);
    const free = await target(ws);
    await delivery(ws, busy, { state: "sending", attempts: 1, claimed_until: 60 });
    const waiting = await delivery(ws, busy);
    const other = await delivery(ws, free);
    const taken = (await claim()).rows.map((row) => row.id);
    expect(taken).toContain(other);
    expect(taken).not.toContain(waiting);
  });

  it("ends a lapsed claim as failed and leaves the failure count of its target as it was", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const id = await target(ws, 2);
    const lapsed = await delivery(ws, id, { state: "sending", attempts: 1, claimed_until: -60 });
    await claim();
    expect(await rowOf(lapsed)).toMatchObject({ state: "failed", last_error_code: "claim_lapsed" });
    expect(await failuresOf(id)).toBe(2);
  });
});

describe("when a delivery is tried again", () => {
  it.each([
    [1, 60],
    [2, 300],
  ])("after attempt %i it waits about %i seconds", async (attempt, seconds) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const id = await delivery(ws, await target(ws));
    await sending(id, attempt);
    await mark(id, attempt, "retry", "upstream_error");
    const row = await rowOf(id);
    expect(row.state).toBe("pending");
    expect(row.wait).toBeGreaterThan(seconds - 10);
    expect(row.wait).toBeLessThanOrEqual(seconds);
  });

  it("ends failed at the third attempt, and every delivery that ends failed adds to its target's count", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const owner = await target(ws);
    const exhausted = await delivery(ws, owner);
    await sending(exhausted, 3);
    await mark(exhausted, 3, "retry", "upstream_error");
    const rejected = await delivery(ws, owner);
    await sending(rejected, 1);
    await mark(rejected, 1, "failed", "upstream_rejected");
    expect([(await rowOf(exhausted)).state, (await rowOf(rejected)).state]).toEqual(["failed", "failed"]);
    expect(await failuresOf(owner)).toBe(2);
  });
});

describe("a rate limit", () => {
  it("waits as long as the chat said up to ten minutes and uses no attempt", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const id = await delivery(ws, await target(ws));
    await sending(id, 1);
    await mark(id, 1, "rate_limited", null, 86_400);
    const row = await rowOf(id);
    expect([row.state, row.attempts]).toEqual(["pending", 0]);
    expect(row.wait).toBeGreaterThan(500);
    expect(row.wait).toBeLessThanOrEqual(600);
  });

  it("ends the delivery failed after ten rate limited rounds in a row, and that counts as a failure", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const owner = await target(ws);
    const id = await delivery(ws, owner);
    for (let round = 1; round <= 9; round++) {
      await sending(id, 1);
      await mark(id, 1, "rate_limited", null, 1);
      expect((await rowOf(id)).state).toBe("pending");
    }
    await sending(id, 1);
    await mark(id, 1, "rate_limited", null, 1);
    expect(await rowOf(id)).toMatchObject({ state: "failed", last_error_code: "rate_limited" });
    expect(await failuresOf(owner)).toBe(1);
  });
});
