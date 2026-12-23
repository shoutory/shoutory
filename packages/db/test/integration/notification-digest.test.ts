import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, LEDGER } from "../support/approval-db.js";
import { freshWorkspace } from "../support/approval-seed.js";
import { asUser, U } from "../support/members-seed.js";

// A digest is one mail for a member and a workspace and a period, whose bounds the worker passes. The run keeps the
// snapshot it read, a member sees only their own rows of their own workspace in a group they switched on, and the state
// of the run outlives the mail row.
const t = approvalDb();

const P1 = ["2026-03-09T08:00:00Z", "2026-03-10T08:00:00Z"] as const;
const P2 = ["2026-03-10T08:00:00Z", "2026-03-11T08:00:00Z"] as const;
const EARLY = "2026-03-10T05:00:00Z";
// The clock, the page size and the last row of the page before; the next due time is read as text so it goes back as is.
const DUE = `SELECT member_id, frequency, local_time, zone, last_period_start, next_due::text AS next_due
  FROM app.digest_due(now(), $1, $2::timestamptz, $3::uuid)`;

interface Seat {
  ws: string;
  member: string;
  user: string;
}

async function seatOf(ws: string, user: string, group: string | null): Promise<Seat> {
  return t.admin(async (client) => {
    const member = (
      await client.query("SELECT id FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
        ws,
        user,
      ])
    ).rows[0].id as string;
    if (group !== null) {
      await client.query(
        `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
         VALUES ($1, $2, $3, 'digest', true)`,
        [ws, member, group],
      );
    }
    return { ws, member, user };
  });
}
const digestMember = async () =>
  seatOf(await t.admin((client) => freshWorkspace(client)), U.editor, "post_failed");

const notify = (seat: Seat, kind = "operation_failed", at = EARLY) =>
  t.admin((client) =>
    client.query(
      `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, created_at, xid)
       VALUES ($1, $2, $3, $4, 'a', $5, pg_current_xact_id())`,
      [seat.ws, seat.user, kind, randomUUID(), at],
    ),
  );
const claim = (seat: Seat, [start, end]: readonly [string, string] = P1) =>
  t.exec(
    LEDGER,
    "SELECT app.digest_claim($1, $2, $3::timestamptz, $4::timestamptz) AS made",
    [seat.ws, seat.member, start, end],
    "worker",
  );
const made = async (seat: Seat, period?: readonly [string, string]) =>
  (await claim(seat, period)).rows[0]?.made;
const runsOf = (ws: string) =>
  t.rows(
    "SELECT period_start, period_end, state, email_outbox_id FROM app.digest_runs WHERE workspace_id = $1 ORDER BY period_start",
    [ws],
  );
const mailsOf = (ws: string, user?: string) =>
  t.rows(
    `SELECT e.id, e.state, e.priority, e.max_attempts, e.vars FROM app.email_outbox AS e
     JOIN auth."user" AS u ON u.email = e.recipient
     WHERE e.workspace_id = $1 AND e.template = 'digest' AND ($2::uuid IS NULL OR u.id = $2) ORDER BY e.created_at`,
    [ws, user ?? null],
  );
const stateOf = async (ws: string) =>
  (await t.exec(asUser(U.editor), "SELECT state FROM app.digest_state($1)", [ws])).rows[0]?.state;

describe("the digest of a period", () => {
  it("an empty period is recorded as empty and sends no mail, and is not made again", async () => {
    const seat = await digestMember();
    expect(await made(seat)).toBe(true);
    expect(await made(seat)).toBe(false);
    expect(await mailsOf(seat.ws)).toEqual([]);
    expect((await runsOf(seat.ws)).map((run) => run.state)).toEqual(["empty"]);
  });

  it("a period with notifications queues one mail of priority 5 and 3 attempts, once", async () => {
    const seat = await digestMember();
    await notify(seat);
    await notify(seat);
    expect(await made(seat)).toBe(true);
    expect(await made(seat)).toBe(false);
    const mails = await mailsOf(seat.ws);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({
      state: "pending",
      priority: 5,
      max_attempts: 3,
      vars: { total: 2, groups: { post_failed: 2 } },
    });
    expect(await stateOf(seat.ws)).toBe("queued");
  });

  it("two concurrent claims of one period make it once", async () => {
    const seat = await digestMember();
    await notify(seat);
    const answers = await Promise.all([claim(seat), claim(seat)]);
    expect(answers.map((answer) => answer.error)).toEqual([undefined, undefined]);
    expect(answers.map((answer) => answer.rows[0]?.made).sort()).toEqual([false, true]);
    expect(await mailsOf(seat.ws)).toHaveLength(1);
    expect(await runsOf(seat.ws)).toHaveLength(1);
  });
});

describe("who gets a digest and what it counts", () => {
  it("a member who is not active gets no digest", async () => {
    const seat = await digestMember();
    await notify(seat);
    await t.admin((client) =>
      client.query(
        "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
        [seat.ws, seat.user],
      ),
    );
    expect(await made(seat)).toBe(false);
    expect(await runsOf(seat.ws)).toEqual([]);
    expect(await mailsOf(seat.ws)).toEqual([]);
  });

  it("counts each member's own rows of their own workspace in the groups they switched on", async () => {
    const wsA = await t.admin((client) => freshWorkspace(client));
    const wsB = await t.admin((client) => freshWorkspace(client));
    const editorA = await seatOf(wsA, U.editor, "post_failed");
    const approverA = await seatOf(wsA, U.approver, "approval_requests");
    const editorB = await seatOf(wsB, U.editor, "post_failed");
    await notify(editorA);
    await notify(editorA);
    // A group the editor did not switch on, and a row of the other member of the same workspace.
    await notify(editorA, "approval_requested");
    await notify(approverA, "approval_requested");
    await notify(approverA);
    await notify(editorB);
    for (const seat of [editorA, approverA, editorB]) expect(await made(seat)).toBe(true);
    const varsOf = async (seat: Seat) => (await mailsOf(seat.ws, seat.user)).map((mail) => mail.vars);
    expect(await varsOf(editorA)).toEqual([{ total: 2, groups: { post_failed: 2 } }]);
    expect(await varsOf(approverA)).toEqual([{ total: 1, groups: { approval_requests: 1 } }]);
    expect(await varsOf(editorB)).toEqual([{ total: 1, groups: { post_failed: 1 } }]);
  });
});

describe("the periods of a digest", () => {
  it("a row that commits after the run read its snapshot lands in the next digest", async () => {
    const seat = await digestMember();
    await notify(seat);
    const late = await t.adminPool().connect();
    try {
      await late.query("BEGIN");
      await late.query(
        `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, created_at, xid)
         VALUES ($1, $2, 'operation_failed', $3, 'a', $4, pg_current_xact_id())`,
        [seat.ws, seat.user, randomUUID(), EARLY],
      );
      await claim(seat);
      await late.query("COMMIT");
    } finally {
      late.release();
    }
    await claim(seat, P2);
    const totals = (await mailsOf(seat.ws)).map((mail) => (mail.vars as { total: number }).total);
    expect(totals).toEqual([1, 1]);
  });

  it("takes the member's latest run by when it was made as the previous one, not the latest period", async () => {
    const seat = await digestMember();
    await notify(seat, "operation_failed", "2026-03-10T09:00:00Z");
    // A later period is made first, then an earlier one: the earlier one must not count what the later one told.
    await claim(seat, P2);
    await claim(seat, P1);
    expect((await mailsOf(seat.ws)).map((mail) => (mail.vars as { total: number }).total)).toEqual([1]);
  });

  it("names the member's schedule and last period for the worker", async () => {
    const seat = await digestMember();
    await claim(seat);
    const due = await t.exec(LEDGER, DUE, [500, null, null], "worker");
    const mine = due.rows.find((row) => row.member_id === seat.member);
    expect(mine).toMatchObject({ frequency: "daily", local_time: "08:00", zone: "UTC" });
    expect(new Date(mine?.last_period_start as string).toISOString()).toBe("2026-03-09T08:00:00.000Z");
  });
});

describe("the members due for a digest, page by page", () => {
  it("names every member once, those who never had one first", async () => {
    const had = [await digestMember(), await digestMember()];
    for (const seat of had) await claim(seat);
    const never = await digestMember();
    const mine = new Set([never, ...had].map((seat) => seat.member));
    const seen: string[] = [];
    let cursor: (string | null)[] = [null, null];
    for (let pages = 0; pages < 200; pages++) {
      const page = await t.exec(LEDGER, DUE, [1, ...cursor], "worker");
      expect(page.error).toBeUndefined();
      const [row] = page.rows;
      if (row === undefined) break;
      if (mine.has(row.member_id as string)) seen.push(row.member_id as string);
      cursor = [row.next_due as string, row.member_id as string];
    }
    expect(seen).toHaveLength(mine.size);
    expect(new Set(seen)).toEqual(mine);
    expect(seen[0]).toBe(never.member);
  });
});

describe("the outcome of a digest", () => {
  it("a mail that ended failed is shown as failed, also after its row is purged", async () => {
    const seat = await digestMember();
    await notify(seat);
    await claim(seat);
    const [mail] = await mailsOf(seat.ws);
    // The attempts themselves are the mail table's own test; here the mail has used them all.
    await t.admin((client) =>
      client.query("UPDATE app.email_outbox SET state = 'failed' WHERE id = $1", [mail?.id]),
    );
    expect((await mailsOf(seat.ws))[0]?.state).toBe("failed");
    expect(await stateOf(seat.ws)).toBe("failed");
    await t.exec(LEDGER, DUE, [500, null, null], "worker");
    await t.admin((client) => client.query("DELETE FROM app.email_outbox WHERE id = $1", [mail?.id]));
    expect((await runsOf(seat.ws))[0]?.state).toBe("failed");
    expect(await stateOf(seat.ws)).toBe("failed");
  });
});
