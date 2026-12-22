import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { OA, U } from "../support/members-seed.js";
import { openTx, waitsOn } from "../support/race.js";

// One call decides up to 25 requests to publish for the caller. The floor: who may call, the locks taken in rank
// order before any item is decided, the audit rows written last, and one failing item that is not a refusal ending the
// whole call with nothing decided.
const t = approvalDb();

const BULK = "SELECT * FROM app.approval_bulk_decide($1, $2::uuid[], $3, $4)";
const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)";
const ONE: Step[] = [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] }];

interface Batch {
  ws: string;
  posts: string[];
  requests: string[];
}
// Posts are made one after the other, so their ids and their requests' ids ascend in the order given.
async function batch(count: number, author = U.editor): Promise<Batch> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws, { steps: ONE });
    const channel = await plantChannel(client, ws);
    const made: Batch = { ws, posts: [], requests: [] };
    for (let at = 0; at < count; at++) {
      const planted = await plantPost(client, ws, { channels: [channel], author });
      made.posts.push(planted.post);
      made.requests.push(await plantRequest(client, ws, { planted, policy, plan }));
    }
    return made;
  });
}

interface Row {
  request_id: string;
  outcome: string;
  sqlstate: string | null;
  message: string | null;
}
const bulk = (who: TenantCtx, ws: string, ids: unknown) => t.exec(who, BULK, [ws, ids, requestId(), IP]);
const stateOf = async (request: string) =>
  (await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [request]))[0]?.state;
const decisionCount = async (ws: string) =>
  (await t.rows("SELECT count(*)::int AS n FROM app.approval_decisions WHERE workspace_id = $1", [ws]))[0]?.n;

describe("who may call the bulk decision", () => {
  const noPrincipalId = (ws: string): TenantCtx => ({
    principalKind: "user",
    organizationId: OA,
    workspaceIds: [ws],
    writeWorkspaceId: ws,
  });
  it.each<[string, (ws: string, elsewhere: string) => TenantCtx]>([
    ["a job principal", (ws) => ({ ...seat(U.approver, ws), principalKind: "job" })],
    ["a user principal with no id", (ws) => noPrincipalId(ws)],
    ["a member of another workspace only", (_ws, elsewhere) => seat(U.approver, elsewhere)],
  ])("%s is refused for the whole call with 42501", async (_who, ctx) => {
    const home = await batch(1);
    const elsewhere = await t.admin((client) => freshWorkspace(client));
    const refused = await bulk(ctx(home.ws, elsewhere), home.ws, [home.requests[0]]);
    expect([refused.error?.code, refused.error?.message]).toEqual([
      "42501",
      expect.stringMatching(/^approval: /),
    ]);
    expect(await stateOf(home.requests[0] as string)).toBe("open");
  });

  it.each<[string, () => unknown]>([
    ["no ids", () => null],
    ["an empty list", () => []],
    ["26 ids", () => Array.from({ length: 26 }, () => randomUUID())],
  ])("%s is refused with 22023 before any request is read", async (_what, ids) => {
    const home = await batch(1);
    const refused = await bulk(seat(U.approver, home.ws), home.ws, ids());
    expect([refused.error?.code, refused.error?.message]).toEqual([
      "22023",
      expect.stringMatching(/^approval: /),
    ]);
  });
});

describe("the ids a bulk decision is given", () => {
  type Answer = [string, string | null];
  const APPROVED: Answer = ["approved", null];
  const ALREADY_DECIDED: Answer = ["refused", "SH409"];
  const NOT_FOUND: Answer = ["refused", "42501"];
  it.each<[string, "twice" | "foreign", Answer[]]>([
    ["a repeated id is decided once", "twice", [APPROVED, ALREADY_DECIDED]],
    ["an id of another workspace is refused as not found", "foreign", [APPROVED, NOT_FOUND]],
  ])("%s", async (_what, which, expected) => {
    const home = await batch(1);
    const other = await batch(1);
    const first = home.requests[0] as string;
    const ids = [first, which === "twice" ? first : (other.requests[0] as string)];
    const answer = await bulk(seat(U.approver, home.ws), home.ws, ids);
    expect(answer.rows.map((row) => [row.outcome, row.sqlstate])).toEqual(expected);
    expect([await stateOf(home.requests[0] as string), await stateOf(other.requests[0] as string)]).toEqual([
      "approved",
      "open",
    ]);
    expect(await decisionCount(home.ws)).toBe(1);
  });
});

async function release(...clients: PoolClient[]): Promise<void> {
  for (const client of clients) {
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  }
}

type Outcome = { rows: Row[] } | { error: unknown };
// One call as its own transaction, ended as soon as it answers so that a waiting writer is let through.
async function ended(client: PoolClient, sql: string, params: unknown[]): Promise<Outcome> {
  try {
    const answered = (await client.query(sql, params)).rows as Row[];
    await client.query("COMMIT");
    return { rows: answered };
  } catch (error) {
    await client.query("ROLLBACK");
    return { error };
  }
}
const rowsOf = (outcome: Outcome): Row[] => {
  if ("error" in outcome) throw outcome.error;
  return outcome.rows;
};
const pidOf = async (client: PoolClient) =>
  (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;

describe("the locks of a bulk decision", { timeout: 30_000 }, () => {
  it("the posts are locked before any item and the audit rows last: a writer that holds the second post and then an audit row is waited out with no deadlock", async () => {
    const home = await batch(2);
    const [first, second] = home.requests as [string, string];
    const holder = await openTx(t.adminPool(), seat(U.admin, home.ws));
    const caller = await openTx(t.pool("app"), seat(U.approver, home.ws));
    try {
      await holder.query("SELECT 1 FROM app.posts WHERE id = $1 FOR NO KEY UPDATE", [home.posts[1]]);
      const [pid, holderPid] = [await pidOf(caller), await pidOf(holder)];
      const pending = ended(caller, BULK, [home.ws, [first, second], requestId(), IP]);
      await waitsOn(t.rows, pid, holderPid);
      await holder.query(
        "SELECT app.audit_insert('approval.decided', 'approval_request', $1, $2, $3, '{}'::jsonb)",
        [second, requestId(), IP],
      );
      await holder.query("COMMIT");
      expect(rowsOf(await pending).map((row) => row.outcome)).toEqual(["approved", "approved"]);
    } finally {
      await release(holder, caller);
    }
  });
});

describe("a bulk decision beside other writers", { timeout: 30_000 }, () => {
  it("two calls over the same twelve requests in opposite order finish with no deadlock and each request is approved once", async () => {
    const home = await batch(12);
    const forward = home.requests;
    const backward = [...forward].reverse();
    const one = await openTx(t.pool("app"), seat(U.approver, home.ws));
    const two = await openTx(t.pool("app"), seat(U.approver, home.ws));
    try {
      const answers = await Promise.all([
        ended(one, BULK, [home.ws, forward, requestId(), IP]),
        ended(two, BULK, [home.ws, backward, requestId(), IP]),
      ]);
      const seen = answers.flatMap(rowsOf);
      for (const request of forward) {
        expect(seen.filter((row) => row.request_id === request && row.outcome === "approved")).toHaveLength(
          1,
        );
      }
      expect(await decisionCount(home.ws)).toBe(12);
    } finally {
      await release(one, two);
    }
  });

  it("a call against a single decision of the second request waits for it and answers that request already decided", async () => {
    const home = await batch(2);
    const [first, second] = home.requests as [string, string];
    const single = await openTx(t.pool("app"), seat(U.approver, home.ws));
    const caller = await openTx(t.pool("app"), seat(U.approver, home.ws));
    try {
      await single.query(DECIDE, [home.ws, second, "approve", null, FACTS, requestId(), IP]);
      const [pid, singlePid] = [await pidOf(caller), await pidOf(single)];
      const pending = ended(caller, BULK, [home.ws, [first, second], requestId(), IP]);
      await waitsOn(t.rows, pid, singlePid);
      await single.query("COMMIT");
      const rows = rowsOf(await pending);
      expect(rows.map((row) => [row.request_id, row.outcome, row.sqlstate])).toEqual([
        [first, "approved", null],
        [second, "refused", "SH409"],
      ]);
      expect(rows[1]?.message).toContain("already_decided");
      expect(await decisionCount(home.ws)).toBe(2);
    } finally {
      await release(single, caller);
    }
  });
});

describe("what a bulk decision writes", () => {
  it("never approves the author's own post", async () => {
    const home = await batch(1, U.approver);
    await t.admin((client) => markNeedsApproval(client, home.ws, U.approver));
    const answer = await bulk(seat(U.approver, home.ws), home.ws, home.requests);
    expect(answer.error).toBeUndefined();
    expect(answer.rows.map((row) => [row.outcome, row.sqlstate])).toEqual([["refused", "SH403"]]);
    expect(answer.rows[0]?.message).toContain("self_approval_forbidden");
    expect([await stateOf(home.requests[0] as string), await decisionCount(home.ws)]).toEqual(["open", 0]);
  });

  it("leaves one audit row for each decided item in the order asked, equal to a single decision's, and none for a stale or refused one", async () => {
    const home = await batch(4);
    const [a, b, c, d] = home.requests as [string, string, string, string];
    await t.rows(
      `UPDATE app.approval_requests SET variant_fingerprints =
         (SELECT jsonb_object_agg(k, 'changed') FROM jsonb_object_keys(variant_fingerprints) AS k) WHERE id = $1`,
      [b],
    );
    const bulkId = requestId();
    const decided = await t.exec(seat(U.approver, home.ws), BULK, [home.ws, [a, b, c], bulkId, IP]);
    expect(decided.error).toBeUndefined();
    expect(decided.rows.map((row) => row.outcome)).toEqual(["approved", "stale_version", "approved"]);
    const singleId = requestId();
    await t.exec(seat(U.approver, home.ws), DECIDE, [home.ws, d, "approve", null, FACTS, singleId, IP]);
    const audit = await t.rows(
      `SELECT resource_kind, resource_id, request_id, actor_ref, metadata FROM app.audit_logs
       WHERE workspace_id = $1 AND action = 'approval.decided' ORDER BY at, id`,
      [home.ws],
    );
    const expected = (request: string, post: string, id: string) => ({
      resource_kind: "approval_request",
      resource_id: request,
      request_id: id,
      actor_ref: U.approver,
      metadata: { decision: "approve", step_no: 1, outcome: "approved", post_id: post },
    });
    expect(audit).toEqual([
      expected(a, home.posts[0] as string, bulkId),
      expected(c, home.posts[2] as string, bulkId),
      expected(d, home.posts[3] as string, singleId),
    ]);
  });
});

// A decision store that fails with a state the call treats as a refusal, but with a message of its own.
async function failDecisionsOf(request: string): Promise<void> {
  const name = `bulk_break_${request.replaceAll("-", "")}`;
  await t.rows(
    `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       IF NEW.request_id = '${request}' THEN RAISE EXCEPTION 'the decision store is broken' USING ERRCODE = '22023'; END IF;
       RETURN NEW;
     END $$`,
  );
  await t.rows(
    `CREATE TRIGGER ${name} BEFORE INSERT ON app.approval_decisions FOR EACH ROW EXECUTE FUNCTION public.${name}()`,
  );
}

describe("a bulk decision that meets an error of its own", () => {
  it.each<[string, string, (broken: string) => Promise<unknown>]>([
    [
      "an item the locks cannot read",
      "22P02",
      (broken) =>
        t.rows(
          `UPDATE app.approval_requests SET variant_fingerprints = '{"not-a-uuid": "x"}'::jsonb WHERE id = $1`,
          [broken],
        ),
    ],
    [
      "an item that fails inside its decision after a good one",
      "22P02",
      (broken) =>
        t.rows(
          `UPDATE app.approval_requests SET step_plan = jsonb_set(step_plan, '{0,min_approvals}', '"many"') WHERE id = $1`,
          [broken],
        ),
    ],
    ["an item that fails with a refusal state and a message that is not a refusal", "22023", failDecisionsOf],
  ])("%s: the call ends with the error and writes nothing", async (_what, code, break_) => {
    const home = await batch(3);
    const [a, broken, c] = home.requests as [string, string, string];
    await break_(broken);
    const answer = await bulk(seat(U.approver, home.ws), home.ws, [a, broken, c]);
    expect([answer.error?.code, answer.rows]).toEqual([code, []]);
    expect(await Promise.all(home.requests.map(stateOf))).toEqual(["open", "open", "open"]);
    const written = await t.rows(
      `SELECT (SELECT count(*) FROM app.approval_decisions WHERE workspace_id = $1)::int AS decisions,
              (SELECT count(*) FROM app.approval_grants WHERE workspace_id = $1)::int AS grants,
              (SELECT count(*) FROM app.audit_logs WHERE workspace_id = $1 AND action = 'approval.decided')::int AS audits`,
      [home.ws],
    );
    expect(written).toEqual([{ decisions: 0, grants: 0, audits: 0 }]);
  });
});
