import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import {
  openPortalTx,
  PORTAL_DECIDE,
  plantContact,
  plantGrant,
  plantPortalPolicy,
  portalCtx,
  portalDecideParams,
  portalExec,
} from "../support/portal-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

const t = approvalDb();

const MEMBER_DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)";
const WITHDRAW = "SELECT app.withdraw_approval_request($1, $2, $3, $4)";
const REVOKE = "SELECT app.revoke_portal_grant($1, $2)";
const ISSUE = "SELECT app.issue_portal_grant($1, $2, $3, $4::jsonb, $5, $6) AS id";
const SCHEDULE = `SELECT * FROM app.post_schedule($1, $2, NULL, '2099-07-01 10:00', 'UTC',
  '2099-07-01T10:00:00Z', false, $3, NULL)`;

type Kind = "member" | "portal";
interface Home {
  kind: Kind;
  ws: string;
  post: string;
  variants: string[];
  request: string;
  deciders: { ctx: TenantCtx; grant?: string; contact?: string }[];
}

async function home(kind: Kind, min = 1): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const planted = await plantPost(client, ws);
    if (kind === "member") {
      const { policy, plan } = await plantPolicy(client, ws, {
        steps: [{ step_no: 1, kind: "members", min_approvals: min, approvers: [U.approver, U.admin] }],
      });
      const request = await plantRequest(client, ws, { planted, policy, plan });
      return {
        kind,
        ws,
        post: planted.post,
        variants: planted.variants,
        request,
        deciders: [{ ctx: seat(U.approver, ws) }, { ctx: seat(U.admin, ws) }],
      };
    }
    const contacts = [await plantContact(client, ws), await plantContact(client, ws)];
    const { policy, plan } = await plantPortalPolicy(client, ws, contacts, min);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    const deciders = [];
    for (const contact of contacts) {
      const { grant } = await plantGrant(client, ws, contact, {
        items: [{ post: planted.post, version: planted.version }],
      });
      deciders.push({ ctx: portalCtx(ws, grant), grant, contact });
    }
    return { kind, ws, post: planted.post, variants: planted.variants, request, deciders };
  });
}

const decideCall = (h: Home, decision: string, note: string | null) =>
  h.kind === "member"
    ? { sql: MEMBER_DECIDE, params: [h.ws, h.request, decision, note, FACTS, requestId(), IP], link: null }
    : {
        sql: PORTAL_DECIDE,
        params: portalDecideParams(h.ws, h.request, FACTS, requestId(), IP, decision, note),
        link: "review" as const,
      };

async function decide(h: Home, who: number, decision = "approve", note: string | null = null) {
  const call = decideCall(h, decision, note);
  return portalExec(
    t.pool("app"),
    (h.deciders[who] as Home["deciders"][number]).ctx,
    call.link,
    call.sql,
    call.params,
  );
}
const decisionsOf = (h: Home) =>
  t.rows("SELECT decision FROM app.approval_decisions WHERE request_id = $1 ORDER BY created_at, id", [
    h.request,
  ]);
const reasonOf = (answer: { error?: { code?: string; message?: string } | undefined }) =>
  [answer.error?.code, answer.error?.message?.replace(/^approval: /, "")] as const;

const EXPECTED = [
  ["recorded", "approved"],
  ["SH409", "already_decided"],
  "22023",
  "22023",
  "22023",
  ["SH409", "request_not_open"],
  ["stale_version", 0],
];

describe("one decide core serves a member and a portal contact", () => {
  const SCENARIOS: [string, (h: Home) => Promise<unknown>, number][] = [
    [
      "a step of two approvals records the first and approves with the second",
      async (h) => [(await decide(h, 0)).rows[0]?.outcome, (await decide(h, 1)).rows[0]?.outcome],
      2,
    ],
    [
      "the same decider twice is already_decided",
      async (h) => {
        await decide(h, 0);
        return reasonOf(await decide(h, 0));
      },
      2,
    ],
    [
      "request_changes without a note is refused",
      async (h) => (await decide(h, 0, "request_changes")).error?.code,
      1,
    ],
    ["an unknown decision is refused", async (h) => (await decide(h, 0, "maybe")).error?.code, 1],
    [
      "a missing decision is refused",
      async (h) => (await decide(h, 0, null as unknown as string)).error?.code,
      1,
    ],
    [
      "a withdrawn request is not open",
      async (h) => {
        await t.rows("UPDATE app.approval_requests SET state = 'withdrawn' WHERE id = $1", [h.request]);
        return reasonOf(await decide(h, 0));
      },
      1,
    ],
    [
      "a target changed since the request opened is stale_version and writes no decision",
      async (h) => {
        await t.admin(async (client) => {
          const newer = await plantVersion(client, h.ws, h.post, 2, U.editor);
          await client.query("UPDATE app.post_variants SET frozen_version_id = $1 WHERE id = $2", [
            newer,
            h.variants[0],
          ]);
        });
        return [(await decide(h, 0)).rows[0]?.outcome, (await decisionsOf(h)).length];
      },
      1,
    ],
  ];
  SCENARIOS.forEach(([title, run, min], at) => {
    it.each<Kind>(["member", "portal"])(`${title} (%s)`, async (kind) => {
      expect(await run(await home(kind, min))).toEqual(EXPECTED[at]);
    });
  });
});

describe("the portal decider", () => {
  it("is not the author, may approve once, and the decision names its grant", async () => {
    const h = await home("portal");
    const done = await decide(h, 0);
    expect(done.rows[0]).toMatchObject({ outcome: "approved", request_state: "approved" });
    const rows = await t.rows(
      "SELECT decider_kind, decider_id, portal_grant_id, claimed_identity_id FROM app.approval_decisions WHERE request_id = $1",
      [h.request],
    );
    expect(rows).toEqual([
      {
        decider_kind: "portal",
        decider_id: h.deciders[0]?.contact,
        portal_grant_id: h.deciders[0]?.grant,
        claimed_identity_id: expect.any(String),
      },
    ]);
  });

  it("a contact who is not in the step cannot decide", async () => {
    const h = await home("portal");
    const outsider = await t.admin(async (client) => {
      const contact = await plantContact(client, h.ws);
      const post = await plantPost(client, h.ws);
      return plantGrant(client, h.ws, contact, { items: [{ post: post.post, version: post.version }] });
    });
    const call = decideCall(h, "approve", null);
    const answer = await portalExec(
      t.pool("app"),
      portalCtx(h.ws, outsider.grant),
      "review",
      call.sql,
      call.params,
    );
    expect(answer.error?.code).toBe("42501");
  });
});

describe("decisions racing", () => {
  it("two contacts deciding a min_approvals = 1 portal step at once: one decision row wins, the other gets already_decided", async () => {
    const h = await home("portal");
    const first = await openPortalTx(t.pool("app"), (h.deciders[0] as Home["deciders"][number]).ctx);
    const second = await openPortalTx(t.pool("app"), (h.deciders[1] as Home["deciders"][number]).ctx);
    const raced = await holdThenRace(t.rows, first, second, (client) => {
      const call = decideCall(h, "approve", null);
      return client.query(call.sql, call.params);
    });
    const error = raced.secondError as { code?: string; message?: string } | undefined;
    expect([error?.code, error?.message]).toEqual(["SH409", expect.stringContaining("already_decided")]);
    expect((await decisionsOf(h)).map((row) => row.decision)).toEqual(["approve"]);
    const grants = await t.rows("SELECT count(*)::int AS n FROM app.approval_grants WHERE request_id = $1", [
      h.request,
    ]);
    expect(grants[0]?.n).toBe(1);
  });

  it.each(["withdraw first", "decide first"])(
    "a portal decision against a member withdraw, %s: the one request lock decides the order",
    async (order) => {
      const h = await home("portal");
      const portal = await openPortalTx(t.pool("app"), (h.deciders[0] as Home["deciders"][number]).ctx);
      const member = await openTx(t.pool("app"), seat(U.editor, h.ws));
      const call = decideCall(h, "approve", null);
      const write = (client: PoolClient) =>
        client === portal
          ? client.query(call.sql, call.params)
          : client.query(WITHDRAW, [h.ws, h.request, requestId(), IP]);
      const [first, second] = order === "withdraw first" ? [member, portal] : [portal, member];
      const raced = await holdThenRace(t.rows, first, second, (client) => write(client));
      const error = raced.secondError as { code?: string; message?: string } | undefined;
      const states = await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [h.request]);
      expect([error?.code, states[0]?.state, (await decisionsOf(h)).length]).toEqual(
        order === "withdraw first" ? ["SH409", "withdrawn", 0] : ["SH409", "approved", 1],
      );
      expect(error?.message).toContain("request_not_open");
    },
  );
});

describe("a portal decision against an Owner override", () => {
  const OVERRIDE = "SELECT app.owner_override_publish($1, $2, $3, $4::jsonb, $5, $6)";

  it.each(["override first", "decide first"])(
    "%s: the one request lock decides who approves and the other finds the request closed",
    async (order) => {
      const h = await home("portal");
      const allow = "UPDATE app.approval_policies SET allow_owner_override = true WHERE workspace_id = $1";
      await t.admin((client) => client.query(allow, [h.ws]));
      const portal = await openPortalTx(t.pool("app"), (h.deciders[0] as Home["deciders"][number]).ctx);
      const owner = await openTx(t.pool("app"), seat(U.owner, h.ws));
      const call = decideCall(h, "approve", null);
      const reason = "client asked for it before the embargo";
      const overrideParams = [h.ws, h.request, reason, FACTS, requestId(), IP];
      const write = (client: PoolClient) =>
        client === portal ? client.query(call.sql, call.params) : client.query(OVERRIDE, overrideParams);
      const [first, second] = order === "override first" ? [owner, portal] : [portal, owner];
      const raced = await holdThenRace(t.rows, first, second, (client) => write(client));
      const error = raced.secondError as { code?: string; message?: string } | undefined;
      const states = await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [h.request]);
      const kinds = await t.rows("SELECT decider_kind FROM app.approval_decisions WHERE request_id = $1", [
        h.request,
      ]);
      expect([error?.code, states[0]?.state, kinds.map((row) => row.decider_kind)]).toEqual([
        "SH409",
        "approved",
        [order === "override first" ? "member" : "portal"],
      ]);
      // A request the override approved reads as decided to the contact; the override finds a decided request closed.
      expect(error?.message).toContain(order === "override first" ? "already_decided" : "request_not_open");
    },
  );
});

interface Scope {
  ws: string;
  contact: string;
  post: string;
  version: string;
  grant: string | undefined;
}
async function scopeWorld(withGrant: boolean): Promise<Scope> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const contact = await plantContact(client, ws);
    await plantChannel(client, ws);
    await plantPortalPolicy(client, ws, [contact]);
    const planted = await plantPost(client, ws, { state: "draft" });
    const grant = withGrant
      ? (await plantGrant(client, ws, contact, { scope: "workspace_review_scope" })).grant
      : undefined;
    return { ws, contact, post: planted.post, version: planted.version, grant };
  });
}
const ORDERS = ["the admin call first", "the submit first"];

async function raceAdminAndSubmit(s: Scope, order: string, adminCall: { sql: string; params: unknown[] }) {
  const admin = await openTx(t.pool("app"), seat(U.admin, s.ws));
  const editor = await openTx(t.pool("app"), seat(U.editor, s.ws));
  const [first, second] = order === ORDERS[0] ? [admin, editor] : [editor, admin];
  const raced = await holdThenRace(t.rows, first, second, (client) =>
    client === admin
      ? client.query(adminCall.sql, adminCall.params)
      : client.query(SCHEDULE, [s.ws, s.post, s.version]),
  );
  expect(raced.secondError).toBeUndefined();
}

const REVOKED_AFTER = `SELECT (SELECT count(*)::int FROM app.approval_requests WHERE post_id = $1) AS requests,
  (SELECT count(*)::int FROM app.client_review_items WHERE grant_id = $2 AND revoked_at IS NULL) AS live,
  (SELECT revoked_at IS NOT NULL FROM app.portal_grants WHERE id = $2) AS revoked`;
const ISSUED_AFTER = `SELECT (SELECT count(*)::int FROM app.portal_grants WHERE portal_contact_id = $1) AS grants,
  (SELECT count(*)::int FROM app.approval_requests r WHERE r.post_id = $2 AND r.state = 'open'
     AND NOT EXISTS (SELECT 1 FROM app.client_review_items i
       JOIN app.portal_grants g ON g.id = i.grant_id AND g.portal_contact_id = $1
       WHERE i.post_id = r.post_id AND i.version_id = r.version_id AND i.revoked_at IS NULL)) AS uncovered,
  (SELECT count(*)::int FROM app.approval_requests WHERE post_id = $2 AND state = 'open') AS open`;

describe("scope grants and a concurrent submit", () => {
  it.each(ORDERS)(
    "revoke against submit, %s: no live item row is left on the revoked grant",
    async (order) => {
      const s = await scopeWorld(true);
      await raceAdminAndSubmit(s, order, { sql: REVOKE, params: [s.ws, s.grant] });
      expect(await t.rows(REVOKED_AFTER, [s.post, s.grant])).toEqual([
        { requests: 1, live: 0, revoked: true },
      ]);
    },
  );

  it.each(ORDERS)(
    "issue against submit, %s: no open request is left without its scope-grant row",
    async (order) => {
      const s = await scopeWorld(false);
      const expires = new Date(Date.now() + 14 * 86_400_000).toISOString();
      const token = createHash("sha256").update(randomUUID()).digest();
      const params = [s.ws, s.contact, "workspace_review_scope", null, token, expires];
      await raceAdminAndSubmit(s, order, { sql: ISSUE, params });
      expect(await t.rows(ISSUED_AFTER, [s.contact, s.post])).toEqual([{ grants: 1, uncovered: 0, open: 1 }]);
    },
  );
});

describe("a grant revoked against a portal write", () => {
  const COMMENT = "SELECT app.portal_comment($1, $2, $3, $4::jsonb, $5, $6, $7)";

  it.each([
    ["decide", "the revoke first"],
    ["decide", "the write first"],
    ["comment", "the revoke first"],
    ["comment", "the write first"],
  ])("%s with %s: the write is refused or fully applied", async (write, order) => {
    const h = await home("portal");
    const mine = h.deciders[0] as Home["deciders"][number];
    const items = await t.rows("SELECT version_id FROM app.client_review_items WHERE grant_id = $1", [
      mine.grant,
    ]);
    const portal = await openPortalTx(t.pool("app"), mine.ctx);
    const admin = await openTx(t.pool("app"), seat(U.admin, h.ws));
    const call = decideCall(h, "approve", null);
    const act = (client: PoolClient) => {
      if (client === admin) return client.query(REVOKE, [h.ws, mine.grant]);
      if (write === "decide") return client.query(call.sql, call.params);
      return client.query(COMMENT, [
        h.ws,
        h.post,
        items[0]?.version_id,
        null,
        "a late comment",
        requestId(),
        IP,
      ]);
    };
    const [first, second] = order === "the revoke first" ? [admin, portal] : [portal, admin];
    const raced = await holdThenRace(t.rows, first, second, (client) => act(client));
    const error = raced.secondError as { code?: string } | undefined;
    const after = await t.rows(
      `SELECT (SELECT count(*)::int FROM app.approval_decisions WHERE request_id = $1) AS decisions,
         (SELECT count(*)::int FROM app.content_comments WHERE post_id = $2) AS comments,
         (SELECT revoked_at IS NOT NULL FROM app.portal_grants WHERE id = $3) AS revoked`,
      [h.request, h.post, mine.grant],
    );
    const applied = write === "decide" ? { decisions: 1, comments: 0 } : { decisions: 0, comments: 1 };
    expect([error?.code, after[0]]).toEqual(
      order === "the revoke first"
        ? ["42501", { decisions: 0, comments: 0, revoked: true }]
        : [undefined, { ...applied, revoked: true }],
    );
  });
});

describe("an items issue that replaces a scope grant against a submit", () => {
  it.each(ORDERS)("%s: no live item row is left on the replaced grant", async (order) => {
    const s = await scopeWorld(true);
    const named = JSON.stringify([{ post_id: s.post, version_id: s.version }]);
    const token = createHash("sha256").update(randomUUID()).digest();
    const expires = new Date(Date.now() + 14 * 86_400_000).toISOString();
    await raceAdminAndSubmit(s, order, {
      sql: ISSUE,
      params: [s.ws, s.contact, "items", named, token, expires],
    });
    expect(await t.rows(REVOKED_AFTER, [s.post, s.grant])).toEqual([{ requests: 1, live: 0, revoked: true }]);
  });
});

interface Advance {
  ws: string;
  contact: string;
  post: string;
  version: string;
  request: string;
  grant: string | undefined;
}
// Step 1 is decided by a member, step 2 by the contact.
async function advanceWorld(withGrant: boolean): Promise<Advance> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const contact = await plantContact(client, ws);
    const planted = await plantPost(client, ws);
    const { policy } = await plantPortalPolicy(client, ws, [contact]);
    const plan = [
      { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] },
      { step_no: 2, kind: "portal", min_approvals: 1, contacts: [contact] },
    ];
    const request = await plantRequest(client, ws, { planted, policy, plan: plan as never });
    const grant = withGrant
      ? (await plantGrant(client, ws, contact, { scope: "workspace_review_scope" })).grant
      : undefined;
    return { ws, contact, post: planted.post, version: planted.version, request, grant };
  });
}
const ROWS_OF =
  "SELECT post_id, version_id, revoked_at IS NULL AS live FROM app.client_review_items WHERE grant_id = $1";

describe("a request that advances to a portal step", () => {
  const approve = (a: Advance) => [a.ws, a.request, "approve", null, FACTS, requestId(), IP];

  it("adds the row of a live scope grant of the step's contact when it advances, and not before", async () => {
    const a = await advanceWorld(true);
    expect(await t.rows(ROWS_OF, [a.grant])).toEqual([]);
    const moved = await t.exec(seat(U.approver, a.ws), MEMBER_DECIDE, approve(a));
    expect(moved.rows[0]).toMatchObject({ outcome: "recorded", request_state: "open" });
    expect(await t.rows(ROWS_OF, [a.grant])).toEqual([
      { post_id: a.post, version_id: a.version, live: true },
    ]);
  });

  it.each(["the issue first", "the advance first"])(
    "issue against advance, %s: the grant ends with the row of the request",
    async (order) => {
      const a = await advanceWorld(false);
      const issuer = await openTx(t.pool("app"), seat(U.admin, a.ws));
      const decider = await openTx(t.pool("app"), seat(U.approver, a.ws));
      const expires = new Date(Date.now() + 14 * 86_400_000).toISOString();
      const token = createHash("sha256").update(randomUUID()).digest();
      const issue = [a.ws, a.contact, "workspace_review_scope", null, token, expires];
      const [first, second] = order === "the issue first" ? [issuer, decider] : [decider, issuer];
      const raced = await holdThenRace(t.rows, first, second, (client) =>
        client === issuer ? client.query(ISSUE, issue) : client.query(MEMBER_DECIDE, approve(a)),
      );
      expect(raced.secondError).toBeUndefined();
      const covered = await t.rows(
        `SELECT (SELECT count(*)::int FROM app.client_review_items i
           WHERE i.grant_id = g.id AND i.post_id = $2 AND i.revoked_at IS NULL) AS rows
         FROM app.portal_grants g WHERE g.portal_contact_id = $1`,
        [a.contact, a.post],
      );
      expect(covered.map((row) => row.rows)).toEqual([1]);
    },
  );
});
