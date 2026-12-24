import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantGrant as plantApprovalGrant,
  plantPolicy,
  plantPost,
  plantRequest,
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

// The floor of the portal review slice: what a client session may read, decide and take back, and what it can never reach.
const t = approvalDb();

const LIST = "SELECT * FROM app.portal_review_list($1, $2, $3::jsonb)";
const VIEW = "SELECT app.portal_review_view($1, $2) AS view";
const SHELL = "SELECT app.portal_shell($1) AS shell";
const COMMENTS = "SELECT * FROM app.portal_comments($1, $2, $3, $4::uuid, $5::int)";
const HAS_OPEN = "SELECT app.portal_has_open_comment($1, $2, $3) AS open";
const MEDIA = "SELECT * FROM app.portal_media($1, $2, $3)";
const UNDO = "SELECT app.portal_undo($1, $2, $3, $4) AS state";
const COMMENT = "SELECT app.portal_comment($1, $2, $3, $4::jsonb, $5, $6, $7) AS id";
const MEMBER_UNDO = "SELECT app.undo_approval_decision($1, $2, $3, $4)";
const REVOKE = "SELECT app.revoke_portal_grant($1, $2)";
const digest = (text: string) => createHash("sha256").update(text).digest();

interface World {
  ws: string;
  post: string;
  version: string;
  variants: string[];
  request: string;
  policy: string;
  contacts: string[];
  grants: string[];
}

// A portal step decided by `contacts` contacts, each holding a live grant that names the one post version.
async function world(contacts = 2, min = 1): Promise<World> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const planted = await plantPost(client, ws);
    const made: string[] = [];
    for (let at = 0; at < contacts; at += 1) made.push(await plantContact(client, ws));
    const { policy, plan } = await plantPortalPolicy(client, ws, made, min);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    const grants: string[] = [];
    for (const contact of made) {
      const { grant } = await plantGrant(client, ws, contact, {
        items: [{ post: planted.post, version: planted.version }],
      });
      grants.push(grant);
    }
    return {
      ws,
      post: planted.post,
      version: planted.version,
      variants: planted.variants,
      request,
      policy,
      contacts: made,
      grants,
    };
  });
}

const ctxOf = (w: World, who = 0): TenantCtx => portalCtx(w.ws, w.grants[who] as string);
const asPortal = (w: World, sql: string, params: unknown[], who = 0) =>
  portalExec(t.pool("app"), ctxOf(w, who), "review", sql, params);
const decideAs = (w: World, who: number, decision = "approve", note: string | null = null) =>
  asPortal(
    w,
    PORTAL_DECIDE,
    portalDecideParams(w.ws, w.request, FACTS, requestId(), IP, decision, note),
    who,
  );
const undoAs = (w: World, who = 0) => asPortal(w, UNDO, [w.ws, w.request, requestId(), IP], who);

const comment = (
  w: World,
  o: { kind: "member" | "portal"; author: string; visibility: string; body: string },
) =>
  t.rows(
    `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [w.ws, w.post, w.version, o.visibility, o.kind, o.author, o.body],
  );

describe("a direct query in a portal context", () => {
  it("a direct SELECT in a portal context returns zero rows of client_review_items and content_comments", async () => {
    const w = await world(1);
    await comment(w, {
      kind: "portal",
      author: w.contacts[0] as string,
      visibility: "client",
      body: "own",
    });
    const [reviews, comments] = await Promise.all([
      asPortal(w, "SELECT grant_id FROM app.client_review_items", []),
      asPortal(w, "SELECT author_id, body FROM app.content_comments", []),
    ]);
    expect([reviews.error, reviews.rows, comments.error, comments.rows]).toEqual([
      undefined,
      [],
      undefined,
      [],
    ]);
    const stored = await t.rows(
      "SELECT (SELECT count(*)::int FROM app.client_review_items WHERE grant_id = $1) AS items," +
        " (SELECT count(*)::int FROM app.content_comments WHERE post_id = $2) AS comments",
      [w.grants[0], w.post],
    );
    expect(stored).toEqual([{ items: 1, comments: 1 }]);
  });
});

describe("portal_comments", () => {
  it("hides another contact's comment and a team-only comment, and no row carries author_id", async () => {
    const w = await world(2);
    const [mine, theirs] = w.contacts as [string, string];
    await comment(w, { kind: "portal", author: mine, visibility: "client", body: "from me" });
    await comment(w, {
      kind: "portal",
      author: theirs,
      visibility: "client",
      body: "from the other contact",
    });
    await comment(w, { kind: "member", author: U.editor, visibility: "team", body: "team only" });
    await comment(w, {
      kind: "member",
      author: U.editor,
      visibility: "client",
      body: "team to client",
    });
    const seen = await asPortal(w, COMMENTS, [w.ws, w.post, w.version, null, 50]);
    expect(seen.error).toBeUndefined();
    expect(
      seen.rows
        .map((row) => [row.body, row.mine, row.from_team])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["from me", true, false],
      ["team to client", false, true],
    ]);
    for (const row of seen.rows) {
      expect(Object.keys(row).sort()).toEqual(
        ["anchor", "body", "created_at", "edited", "from_team", "id", "mine", "resolved"].sort(),
      );
    }
  });
});

describe("portal_review_view decisions", () => {
  it("shows a decision with its four fields and never an override flag", async () => {
    const w = await world(1);
    expect((await decideAs(w, 0)).error).toBeUndefined();
    const seen = await asPortal(w, VIEW, [w.ws, w.request]);
    const view = seen.rows[0]?.view as { decisions: Record<string, unknown>[] } | undefined;
    expect((view?.decisions ?? []).map((row) => Object.keys(row).sort())).toEqual([
      ["claimed_name", "comment", "decided_at", "decision"],
    ]);
  });
});

describe("portal_decide", () => {
  it("refuses reject and writes nothing", async () => {
    const w = await world(1);
    const answer = await decideAs(w, 0, "reject", "no thanks");
    expect(answer.error?.code).toBe("22023");
    expect(await t.rows("SELECT 1 FROM app.approval_decisions WHERE request_id = $1", [w.request])).toEqual(
      [],
    );
  });

  it("writes an approval.decided audit row that carries claimed_identity_id and the IP digest", async () => {
    const w = await world(1);
    const id = requestId();
    const answer = await asPortal(w, PORTAL_DECIDE, portalDecideParams(w.ws, w.request, FACTS, id, IP));
    expect(answer.error).toBeUndefined();
    const decision = (
      await t.rows("SELECT claimed_identity_id FROM app.approval_decisions WHERE request_id = $1", [
        w.request,
      ])
    )[0];
    const audit = await t.rows(
      `SELECT actor_kind, actor_ref, metadata ->> 'claimed_identity_id' AS identity,
         metadata ->> 'portal_grant_id' AS grant_id, ip_hmac = $2 AS same_ip
       FROM app.audit_logs WHERE action = 'approval.decided' AND request_id = $1`,
      [id, IP],
    );
    expect(decision?.claimed_identity_id).not.toBeNull();
    expect(audit).toEqual([
      {
        actor_kind: "portal",
        actor_ref: w.contacts[0],
        identity: decision?.claimed_identity_id,
        grant_id: w.grants[0],
        same_ip: true,
      },
    ]);
  });
});

// Approved by a contact `ago` minutes back, its grants live or consumed, as admission would have left them.
async function approvedBy(
  who: number,
  ago: number,
  consumed: boolean,
): Promise<World & { identity: string }> {
  const w = await world(2);
  return t.admin(async (client) => {
    const identity = (
      await client.query(
        `INSERT INTO app.portal_contact_identities (workspace_id, portal_contact_id, claimed_name, claimed_email)
         VALUES ($1, $2, 'A Client', 'client@example.test') RETURNING id`,
        [w.ws, w.contacts[who]],
      )
    ).rows[0].id as string;
    await client.query(
      `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
         claimed_identity_id, portal_grant_id, created_at)
       VALUES ($1, $2, 1, 'portal', $3, 'approve', 0, $4, $5, now() - make_interval(mins => $6))`,
      [w.ws, w.request, w.contacts[who], identity, w.grants[who], ago],
    );
    await client.query("UPDATE app.approval_requests SET state = 'approved' WHERE id = $1", [w.request]);
    const grant = await plantApprovalGrant(client, w.ws, {
      request: w.request,
      variant: w.variants[0] as string,
    });
    if (consumed)
      await client.query("UPDATE app.approval_grants SET consumed_at = now() WHERE id = $1", [grant]);
    return { ...w, identity };
  });
}

const decisionsOf = (w: World) =>
  t.rows(
    "SELECT decision, decider_kind, portal_grant_id, claimed_identity_id FROM app.approval_decisions WHERE request_id = $1 ORDER BY created_at, id",
    [w.request],
  );

const UNDO_CASES = [
  {
    title: "the decider inside 10 minutes",
    who: 0,
    ago: 2,
    consumed: false,
    code: undefined,
    reason: "",
  },
  {
    title: "another contact",
    who: 1,
    ago: 2,
    consumed: false,
    code: "SH403",
    reason: "not_decider",
  },
  {
    title: "the decider after 10 minutes",
    who: 0,
    ago: 11,
    consumed: false,
    code: "SH409",
    reason: "undo_window_closed",
  },
  {
    title: "the decider after admission consumed the grant",
    who: 0,
    ago: 2,
    consumed: true,
    code: "SH409",
    reason: "grant_consumed",
  },
  {
    title: "the decider on a request that a newer request followed",
    who: 0,
    ago: 2,
    consumed: false,
    later: "same",
    code: "SH409",
    reason: "request_replaced",
  },
  {
    title: "the decider beside a newer request of another kind",
    who: 0,
    ago: 2,
    consumed: false,
    later: "kind",
    code: undefined,
    reason: "",
  },
  {
    title: "the decider beside a newer request on another post",
    who: 0,
    ago: 2,
    consumed: false,
    later: "post",
    code: undefined,
    reason: "",
  },
  {
    title: "the decider on the newest request of the post",
    who: 0,
    ago: 2,
    consumed: false,
    later: "behind",
    code: undefined,
    reason: "",
  },
] as {
  title: string;
  who: number;
  ago: number;
  consumed: boolean;
  later?: Later;
  code: string | undefined;
  reason: string;
}[];

// Another request in the workspace: "same" is a later request of the same post and kind, as an edit after the
// approval makes; "kind" the same post with another kind; "post" another post; "behind" an older approved request
// of the same post and kind, so the home request is the newest.
type Later = "same" | "kind" | "post" | "behind";
const follow = async (w: World, how: Later): Promise<string> => {
  const other = how === "post" ? await t.admin((client) => plantPost(client, w.ws)) : undefined;
  return (
    await t.rows(
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
         state, cycle, variant_fingerprints, requested_by, created_at)
       SELECT workspace_id, coalesce($2::uuid, post_id), coalesce($4::uuid, version_id), CASE WHEN $3 = 'kind' THEN 'edit' ELSE kind END,
         policy_id, policy_version, step_plan, CASE WHEN $3 = 'behind' THEN 'approved' ELSE 'open' END, 0,
         variant_fingerprints, requested_by,
         CASE WHEN $3 = 'behind' THEN created_at - interval '1 hour' ELSE clock_timestamp() END
       FROM app.approval_requests WHERE id = $1 RETURNING id`,
      [w.request, other?.post ?? null, how, other?.version ?? null],
    )
  )[0]?.id as string;
};

describe("portal_undo()", () => {
  it.each(UNDO_CASES)(
    "appends the undone decision and revokes the approval grant inside the window, and is refused otherwise: $title",
    async ({ who, ago, consumed, code, reason, later: how }) => {
      const w = await approvedBy(0, ago, consumed);
      const later = how === undefined ? undefined : await follow(w, how);
      const answer = await undoAs(w, who);
      expect([answer.error?.code, answer.error?.message ?? ""]).toEqual([
        code,
        expect.stringContaining(reason),
      ]);
      const [grant] = await t.rows(
        "SELECT revoked_at, revoke_reason FROM app.approval_grants WHERE request_id = $1",
        [w.request],
      );
      if (code !== undefined) {
        expect(await decisionsOf(w)).toHaveLength(1);
        expect(grant?.revoke_reason).toBeNull();
        if (later !== undefined) {
          expect(
            await t.rows(
              "SELECT state, cycle FROM app.approval_requests WHERE id = ANY($1) ORDER BY created_at",
              [[w.request, later]],
            ),
          ).toEqual([
            { state: "approved", cycle: 0 },
            { state: "open", cycle: 0 },
          ]);
        }
        return;
      }
      expect(await decisionsOf(w)).toEqual([
        expect.objectContaining({ decision: "approve" }),
        {
          decision: "undone",
          decider_kind: "portal",
          portal_grant_id: w.grants[0],
          claimed_identity_id: w.identity,
        },
      ]);
      expect(grant?.revoke_reason).toBe("decision_undone");
      expect(
        await t.rows("SELECT state, cycle, current_step FROM app.approval_requests WHERE id = $1", [
          w.request,
        ]),
      ).toEqual([{ state: "open", cycle: 1, current_step: 1 }]);
    },
  );
});

describe("portal_review_view() of an approved request that a newer request followed", () => {
  it.each([
    { later: "same", replaced: true, undo: null },
    { later: "kind", replaced: false, undo: expect.any(String) },
    { later: "post", replaced: false, undo: expect.any(String) },
    { later: "behind", replaced: false, undo: expect.any(String) },
  ] as { later: Later; replaced: boolean; undo: unknown }[])(
    "with a $later request beside it: replaced is $replaced, where before it the undo was offered",
    async ({ later, replaced, undo }) => {
      const w = await approvedBy(0, 2, false);
      const seen = async () =>
        (await asPortal(w, VIEW, [w.ws, w.request])).rows[0]?.view as {
          undo_until: string | null;
          replaced: boolean;
        };
      expect(await seen()).toMatchObject({ replaced: false, undo_until: expect.any(String) });
      await follow(w, later);
      expect(await seen()).toMatchObject({ replaced, undo_until: undo });
    },
  );
});

describe("portal_undo() refusals and audit", () => {
  it("refuses to undo a request_changes decision", async () => {
    const w = await world(1);
    expect((await decideAs(w, 0, "request_changes", "please shorten")).error).toBeUndefined();
    const answer = await undoAs(w);
    expect(answer.error?.message).toContain("not_decider");
    expect(await decisionsOf(w)).toHaveLength(1);
  });

  it("audits approval.undone under the portal actor with the grant and the claimed identity", async () => {
    const w = await approvedBy(0, 2, false);
    const id = requestId();
    expect((await asPortal(w, UNDO, [w.ws, w.request, id, IP])).error).toBeUndefined();
    const audit = await t.rows(
      `SELECT actor_kind, actor_ref, metadata ->> 'portal_grant_id' AS grant_id,
         metadata ->> 'claimed_identity_id' AS identity, ip_hmac = $2 AS same_ip
       FROM app.audit_logs WHERE action = 'approval.undone' AND request_id = $1`,
      [id, IP],
    );
    expect(audit).toEqual([
      {
        actor_kind: "portal",
        actor_ref: w.contacts[0],
        grant_id: w.grants[0],
        identity: w.identity,
        same_ip: true,
      },
    ]);
  });
});

describe("portal_undo() and the grant that decided", () => {
  it("a new grant of the same contact neither lists nor undoes the old grant's decision", async () => {
    const w = await approvedBy(0, 2, false);
    const fresh = await t.admin(async (client) => {
      await client.query("UPDATE app.portal_grants SET revoked_at = now() WHERE id = $1", [w.grants[0]]);
      await client.query("UPDATE app.client_review_items SET revoked_at = now() WHERE grant_id = $1", [
        w.grants[0],
      ]);
      return plantGrant(client, w.ws, w.contacts[0] as string, {
        items: [{ post: w.post, version: w.version }],
      });
    });
    const next: World = { ...w, grants: [fresh.grant, w.grants[1] as string] };
    const history = await asPortal(next, LIST, [w.ws, true, null]);
    expect([history.error, history.rows]).toEqual([undefined, []]);
    const answer = await undoAs(next);
    expect(answer.error?.message).toContain("not_decider");
    expect(await decisionsOf(w)).toHaveLength(1);
  });

  it("lists this grant's decided requests as history", async () => {
    const w = await approvedBy(0, 2, false);
    const mine = await asPortal(w, LIST, [w.ws, true, null]);
    const other = await asPortal(w, LIST, [w.ws, true, null], 1);
    expect([mine.error, mine.rows.map((row) => row.request_id), other.rows]).toEqual([
      undefined,
      [w.request],
      [],
    ]);
  });
});

describe("portal_undo() racing", () => {
  it.each(["the revoke first", "the undo first"])(
    "undo against a revoke, %s: refused or fully applied",
    async (order) => {
      const w = await approvedBy(0, 2, false);
      const portal = await openPortalTx(t.pool("app"), ctxOf(w), "review");
      const admin = await openTx(t.pool("app"), seat(U.admin, w.ws));
      const act = (client: PoolClient) =>
        client === admin
          ? client.query(REVOKE, [w.ws, w.grants[0]])
          : client.query(UNDO, [w.ws, w.request, requestId(), IP]);
      const [first, second] = order === "the revoke first" ? [admin, portal] : [portal, admin];
      const raced = await holdThenRace(t.rows, first, second, (client) => act(client));
      const code = (raced.secondError as { code?: string } | undefined)?.code;
      const after = await t.rows(
        `SELECT (SELECT count(*)::int FROM app.approval_decisions WHERE request_id = $1 AND decision = 'undone') AS undone,
         (SELECT revoked_at IS NOT NULL FROM app.portal_grants WHERE id = $2) AS revoked`,
        [w.request, w.grants[0]],
      );
      expect([code, after[0]]).toEqual(
        order === "the revoke first"
          ? ["42501", { undone: 0, revoked: true }]
          : [undefined, { undone: 1, revoked: true }],
      );
    },
  );

  it.each(["the undo first", "the decision first"])(
    "undo against a concurrent decision by another contact of a min-2 step, %s: the request ends open in the next cycle",
    async (order) => {
      const w = await world(2, 2);
      expect((await decideAs(w, 0)).error).toBeUndefined();
      const undoer = await openPortalTx(t.pool("app"), ctxOf(w, 0), "review");
      const decider = await openPortalTx(t.pool("app"), ctxOf(w, 1), "review");
      const act = (client: PoolClient) =>
        client === undoer
          ? client.query(UNDO, [w.ws, w.request, requestId(), IP])
          : client.query(PORTAL_DECIDE, portalDecideParams(w.ws, w.request, FACTS, requestId(), IP));
      const [first, second] = order === "the undo first" ? [undoer, decider] : [decider, undoer];
      const raced = await holdThenRace(t.rows, first, second, (client) => act(client));
      expect(raced.secondError).toBeUndefined();
      expect(
        await t.rows("SELECT state, cycle FROM app.approval_requests WHERE id = $1", [w.request]),
      ).toEqual([{ state: "open", cycle: 1 }]);
      const kinds = (await decisionsOf(w)).map((row) => row.decision).sort();
      expect(kinds).toEqual(["approve", "approve", "undone"]);
    },
  );
});

async function waitsOnALock(pid: number): Promise<boolean> {
  for (let wait = 0; wait < 80; wait += 1) {
    if ((await t.rows("SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted", [pid])).length > 0)
      return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

// The policy row is held by someone else; the caller must wait on it before it touches the grants or the request.
async function blocked(
  run: (client: PoolClient) => Promise<unknown>,
  ctx: TenantCtx,
  kind: "review" | null,
  w: World,
) {
  const holder = await t.adminPool().connect();
  await holder.query("BEGIN");
  await holder.query("SELECT 1 FROM app.approval_policies WHERE workspace_id = $1 FOR UPDATE", [w.ws]);
  const caller =
    kind === null ? await openTx(t.pool("app"), ctx) : await openPortalTx(t.pool("app"), ctx, kind);
  const pid = (await caller.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
  const pending = run(caller).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    const waited = await waitsOnALock(pid);
    if (!waited) return { waited };
    const free = await holder.query(
      `SELECT (SELECT count(*)::int FROM (SELECT 1 FROM app.approval_requests WHERE workspace_id = $1 FOR UPDATE NOWAIT) r) AS requests,
         (SELECT count(*)::int FROM (SELECT 1 FROM app.portal_grants WHERE workspace_id = $1 FOR UPDATE NOWAIT) g) AS grants`,
      [w.ws],
    );
    return { waited, ...free.rows[0] };
  } finally {
    await holder.query("COMMIT");
    holder.release();
    const error = (await pending) as { message?: string } | undefined;
    await caller.query("ROLLBACK");
    caller.release();
    expect(error?.message ?? "").not.toContain("deadlock");
  }
}

describe("the lock order of the undo callers", () => {
  it("portal_undo takes the policy row before the grant and the request", async () => {
    const w = await approvedBy(0, 2, false);
    const free = await blocked(
      (c) => c.query(UNDO, [w.ws, w.request, requestId(), IP]),
      ctxOf(w),
      "review",
      w,
    );
    expect(free).toEqual({ waited: true, requests: 1, grants: 2 });
  });

  it("undo_approval_decision takes the policy row before the request", async () => {
    const w = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const planted = await plantPost(client, ws);
      const { policy, plan } = await plantPolicy(client, ws);
      const request = await plantRequest(client, ws, { planted, policy, plan, state: "approved" });
      await client.query(
        `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
         VALUES ($1, $2, 1, 'member', $3, 'approve', 0)`,
        [ws, request, U.approver],
      );
      return { ws, request } as World;
    });
    const free = await blocked(
      (c) => c.query(MEMBER_UNDO, [w.ws, w.request, requestId(), IP]),
      seat(U.approver, w.ws),
      null,
      w,
    );
    expect(free).toEqual({ waited: true, requests: 1, grants: 0 });
  });
});

async function withMedia() {
  const w = await world(1);
  const medium = randomUUID();
  const outside = randomUUID();
  await t.admin(async (client) => {
    const asset = async (id: string, key: string, sha: string) => {
      await client.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, sha256, state, source, created_by)
         VALUES ($1, $2, $3, 'picture.png', 'image/png', 1000, $4, 'ready', 'upload', $5)`,
        [id, w.ws, `ws/${w.ws}/${key}`, digest(sha), U.editor],
      );
      for (const profile of ["thumb", "stripped", "fit-9-9", "fit-8-8"]) {
        await client.query(
          `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
           VALUES ($1, $2, $3, $4, 'ready', $5, 100)`,
          [w.ws, id, profile, `ws/${w.ws}/${key}-${profile}`, digest(`${sha}-${profile}`)],
        );
      }
    };
    await asset(medium, "covered", "covered");
    await asset(outside, "outside", "outside");
    const snapshot = {
      version: 1,
      draft: {
        variants: [
          {
            channel_id: w.variants[0],
            locale: null,
            post_type: "image",
            text: "hello",
            parts: [],
            settings: {},
            media: [{ media_id: medium, alt_text: null, crop: null }],
          },
        ],
      },
      resolved: {
        variants: [{ channel_id: w.variants[0], locale: null, settings: {}, fit: { [medium]: "fit-9-9" } }],
      },
      media: {},
      manifestDigest: {},
    };
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.post_versions SET snapshot = $2::jsonb WHERE id = $1", [
      w.version,
      JSON.stringify(snapshot),
    ]);
    await client.query("COMMIT");
  });
  return { w, medium, outside };
}

describe("portal_media", () => {
  it("serves a covered medium's thumb and stripped copy and nothing else, with one refusal for every other id", async () => {
    const { w, medium, outside } = await withMedia();
    const ok = await asPortal(w, MEDIA, [w.ws, medium, "thumb"]);
    expect([ok.error, ok.rows.length, Object.keys(ok.rows[0] ?? {}).sort()]).toEqual([
      undefined,
      1,
      ["byte_size", "mime", "object_key", "sha256"],
    ]);
    expect((await asPortal(w, MEDIA, [w.ws, medium, "stripped"])).error).toBeUndefined();
    // The smaller copy the shown version names is served; another one of the same file is not.
    expect((await asPortal(w, MEDIA, [w.ws, medium, "fit-9-9"])).rows).toHaveLength(1);
    const refused = await Promise.all(
      [
        [medium, "original"],
        [medium, "fit-8-8"],
        [outside, "fit-9-9"],
        [outside, "thumb"],
        [randomUUID(), "thumb"],
      ].map(([id, profile]) => asPortal(w, MEDIA, [w.ws, id, profile])),
    );
    expect(refused.map((answer) => [answer.error?.code, answer.error?.message])).toEqual(
      Array(5).fill(["42501", "portal: refused"]),
    );
  });

  it("is told by the view which of the smaller copies the shown version sends are ready", async () => {
    const { w, medium } = await withMedia();
    const ready = async () => {
      const [row] = (await asPortal(w, VIEW, [w.ws, w.request])).rows;
      return (row?.view as { ready_copies: string[] } | undefined)?.ready_copies;
    };
    expect(await ready()).toEqual([`${medium}/fit-9-9`]);
    await t.admin((client) =>
      client.query(
        "UPDATE app.media_derivatives SET state = 'pending' WHERE media_id = $1 AND profile = 'fit-9-9'",
        [medium],
      ),
    );
    expect(await ready()).toEqual([]);
  });

  it.each(CALLERS.filter((caller) => caller !== "portal"))(
    "refuses a %s caller with 42501",
    async (caller) => {
      const { w, medium } = await withMedia();
      const other = await world(1);
      const { ctx, kind } = callerOf(caller, w, other);
      const answer = await portalExec(t.pool("app"), ctx, kind, MEDIA, [w.ws, medium, "thumb"]);
      expect(answer.error?.code).toBe("42501");
    },
  );
});

describe("portal_comment", () => {
  it("stores the anchor and audits the IP digest and the request id", async () => {
    const w = await world(1);
    const anchor = {
      variant: { channel_id: randomUUID(), locale: null },
      start: 0,
      end: 5,
      quote: "hello",
    };
    const id = requestId();
    const made = await asPortal(w, COMMENT, [
      w.ws,
      w.post,
      w.version,
      JSON.stringify(anchor),
      "too long",
      id,
      IP,
    ]);
    expect(made.error).toBeUndefined();
    const stored = await t.rows(
      `SELECT c.anchor, c.visibility, a.ip_hmac = $2 AS same_ip FROM app.content_comments c
       JOIN app.audit_logs a ON a.resource_id = c.id::text AND a.action = 'portal.comment_created'
       WHERE c.id = $1 AND a.request_id = $3`,
      [made.rows[0]?.id, IP, id],
    );
    expect(stored).toEqual([{ anchor, visibility: "client", same_ip: true }]);
  });
});

// `count` comments of the version in one statement: every third is a team note and every fifth is resolved.
const fill = (w: World, count: number, visibility: "client" | "mixed" = "mixed") =>
  t.rows(
    `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body, resolved_at)
     SELECT $1, $2, $3, CASE WHEN $5 = 'mixed' AND g % 3 = 0 THEN 'team' ELSE 'client' END, 'member', $4, 'note ' || g,
       CASE WHEN $5 = 'mixed' AND g % 5 = 0 THEN clock_timestamp() END
     FROM generate_series(1, $6::int) AS g RETURNING id`,
    [w.ws, w.post, w.version, U.editor, visibility, count],
  );
const countOf = async (w: World) =>
  (await t.rows("SELECT count(*)::int AS n FROM app.content_comments WHERE version_id = $1", [w.version]))[0]
    ?.n;
const portalComment = (w: World, who = 0) =>
  asPortal(w, COMMENT, [w.ws, w.post, w.version, null, "one more", requestId(), IP], who);

describe("portal_comments is bounded", () => {
  it("pages of 50 by cursor with no overlap and no gap, whatever the size of the thread", async () => {
    const w = await world(1);
    await fill(w, 120, "client");
    const seen: string[] = [];
    const sizes: number[] = [];
    let after: string | null = null;
    for (let page = 0; page < 5; page += 1) {
      const answer = await asPortal(w, COMMENTS, [w.ws, w.post, w.version, after, 50]);
      expect(answer.error).toBeUndefined();
      sizes.push(answer.rows.length);
      seen.push(...answer.rows.map((row) => row.id as string));
      after = (answer.rows.at(-1)?.id as string | undefined) ?? null;
      if (answer.rows.length < 50) break;
    }
    const stored = await t.rows(
      "SELECT id FROM app.content_comments WHERE version_id = $1 ORDER BY created_at, id",
      [w.version],
    );
    expect([sizes, seen]).toEqual([[50, 50, 20], stored.map((row) => row.id)]);
  });

  it.each([
    ["500", 500],
    ["51", 51],
  ])("a limit of %s returns 50 rows", async (_title, limit) => {
    const w = await world(1);
    await fill(w, 60, "client");
    const answer = await asPortal(w, COMMENTS, [w.ws, w.post, w.version, null, limit]);
    expect(answer.rows).toHaveLength(50);
  });

  it("a null cursor is page one", async () => {
    const w = await world(1);
    await fill(w, 3, "client");
    const first = await asPortal(w, COMMENTS, [w.ws, w.post, w.version, null, 2]);
    const stored = await t.rows(
      "SELECT id FROM app.content_comments WHERE version_id = $1 ORDER BY created_at, id LIMIT 2",
      [w.version],
    );
    expect(first.rows.map((row) => row.id)).toEqual(stored.map((row) => row.id));
  });
});

describe("portal_has_open_comment", () => {
  const open = async (w: World, who = 0) =>
    (await asPortal(w, HAS_OPEN, [w.ws, w.post, w.version], who)).rows[0]?.open;

  it("is true for an open client-visible comment and false once it is resolved", async () => {
    const w = await world(1);
    const [made] = await comment(w, {
      kind: "member",
      author: U.editor,
      visibility: "client",
      body: "please fix",
    });
    const before = await open(w);
    await t.admin((client) =>
      client.query("UPDATE app.content_comments SET resolved_at = now() WHERE id = $1", [made?.id]),
    );
    expect([before, await open(w)]).toEqual([true, false]);
  });

  it("does not count a team note or another contact's comment, and sees an open comment beyond the first 50", async () => {
    const w = await world(2);
    await comment(w, { kind: "member", author: U.editor, visibility: "team", body: "team only" });
    await comment(w, {
      kind: "portal",
      author: w.contacts[1] as string,
      visibility: "client",
      body: "someone else",
    });
    const hidden = await open(w);
    await fill(w, 60, "client");
    await t.admin((client) =>
      client.query(
        "UPDATE app.content_comments SET resolved_at = now() WHERE version_id = $1 AND visibility = 'client' AND author_kind = 'member'",
        [w.version],
      ),
    );
    await comment(w, { kind: "member", author: U.editor, visibility: "client", body: "the last one" });
    expect([hidden, await open(w)]).toEqual([false, true]);
  });

  it("refuses a grant that does not cover the version", async () => {
    const w = await world(1);
    const other = await world(1);
    const answer = await portalExec(t.pool("app"), ctxOf(other), "review", HAS_OPEN, [
      w.ws,
      w.post,
      w.version,
    ]);
    expect(answer.error?.code).toBe("42501");
  });
});

describe("portal_comment is capped per version", () => {
  it("passes at 199, refuses the 201st, and counts team notes and resolved comments", async () => {
    const w = await world(1);
    await fill(w, 199);
    const at199 = await portalComment(w);
    const refused = await portalComment(w);
    expect([at199.error, refused.error?.code, refused.error?.message, await countOf(w)]).toEqual([
      undefined,
      "53400",
      "portal: comment_cap",
      200,
    ]);
  });

  it("leaves the client's comments open however many a preview link has taken", async () => {
    const w = await world(1);
    await t.rows(
      `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id,
         body, author_name)
       SELECT $1, $2, $3, 'team', 'share', $4, 'visit ' || g, 'A Visitor' FROM generate_series(1, 200) AS g`,
      [w.ws, w.post, w.version, U.editor],
    );
    expect((await portalComment(w)).error).toBeUndefined();
  });

  it("two creates at 199 leave exactly one success", async () => {
    const w = await world(2);
    await fill(w, 199);
    const first = await openPortalTx(t.pool("app"), ctxOf(w, 0), "review");
    const second = await openPortalTx(t.pool("app"), ctxOf(w, 1), "review");
    const write = (client: PoolClient, n: 1 | 2) =>
      client.query(COMMENT, [w.ws, w.post, w.version, null, `racing ${n}`, requestId(), IP]);
    const raced = await holdThenRace(t.rows, first, second, write);
    expect([(raced.secondError as { code?: string } | undefined)?.code, await countOf(w)]).toEqual([
      "53400",
      200,
    ]);
  });
});

type Caller = "member" | "foreignMember" | "portal" | "foreignPortal" | "calendarPortal" | "job";
const CALLERS: Caller[] = ["member", "foreignMember", "portal", "foreignPortal", "calendarPortal", "job"];

const NEW_DEFINERS: {
  name: string;
  sql: string;
  params: (w: World) => unknown[];
  seen: (rows: Record<string, unknown>[], w: World) => void;
}[] = [
  {
    name: "portal_review_list",
    sql: LIST,
    params: (w) => [w.ws, false, null],
    seen: (rows, w) => expect(rows.map((r) => r.request_id)).toEqual([w.request]),
  },
  {
    name: "portal_review_view",
    sql: VIEW,
    params: (w) => [w.ws, w.request],
    seen: (rows, w) =>
      expect(rows[0]?.view).toMatchObject({
        post_id: w.post,
        version_id: w.version,
        can_decide: true,
      }),
  },
  {
    name: "portal_shell",
    sql: SHELL,
    params: (w) => [w.ws],
    seen: (rows) => expect(rows[0]?.shell).toMatchObject({ contact_name: "portal-reviewer" }),
  },
  {
    name: "portal_comments",
    sql: COMMENTS,
    params: (w) => [w.ws, w.post, w.version, null, 50],
    seen: (rows) => expect(rows).toHaveLength(1),
  },
  {
    name: "portal_has_open_comment",
    sql: HAS_OPEN,
    params: (w) => [w.ws, w.post, w.version],
    seen: (rows) => expect(rows).toEqual([{ open: true }]),
  },
  {
    name: "portal_undo",
    sql: UNDO,
    params: (w) => [w.ws, w.request, requestId(), IP],
    seen: () => undefined,
  },
];

function callerOf(
  caller: Caller,
  w: World,
  other: World,
): { ctx: TenantCtx; kind: "review" | "calendar" | null } {
  switch (caller) {
    case "member":
      return { ctx: seat(U.admin, w.ws), kind: null };
    case "foreignMember":
      return { ctx: seat(U.admin, other.ws), kind: null };
    case "foreignPortal":
      return { ctx: ctxOf(other), kind: "review" };
    case "calendarPortal":
      return { ctx: ctxOf(w), kind: "calendar" };
    default:
      return {
        ctx: {
          principalKind: "job",
          principalId: randomUUID(),
          jobPurpose: "maintenance",
          workspaceIds: [w.ws],
        },
        kind: null,
      };
  }
}

describe("each new portal definer answers a live review session and refuses every other caller", () => {
  for (const spec of NEW_DEFINERS) {
    it(`${spec.name} sees a row it must see`, async () => {
      const w = spec.name === "portal_undo" ? await approvedBy(0, 2, false) : await world(1);
      if (spec.name === "portal_comments" || spec.name === "portal_has_open_comment") {
        await comment(w, {
          kind: "portal",
          author: w.contacts[0] as string,
          visibility: "client",
          body: "mine",
        });
      }
      const answer = await asPortal(w, spec.sql, spec.params(w));
      expect(answer.error).toBeUndefined();
      spec.seen(answer.rows, w);
    });

    it.each(CALLERS.filter((caller) => caller !== "portal"))(
      `${spec.name} refuses a %s caller with 42501`,
      async (caller) => {
        const w = spec.name === "portal_undo" ? await approvedBy(0, 2, false) : await world(1);
        const other = await world(1);
        const { ctx, kind } = callerOf(caller, w, other);
        const answer = await portalExec(t.pool("app"), ctx, kind, spec.sql, spec.params(w));
        expect(answer.error?.code).toBe("42501");
      },
    );
  }
});

describe("each new portal definer refuses a malformed argument", () => {
  it.each([
    ["portal_review_list with a null mode", LIST, (w: World) => [w.ws, null, null]],
    [
      "portal_review_list with a malformed cursor",
      LIST,
      (w: World) => [w.ws, false, JSON.stringify({ request_id: "not-a-uuid" })],
    ],
    ["portal_review_view with a null request", VIEW, (w: World) => [w.ws, null]],
    ["portal_comments with a null version", COMMENTS, (w: World) => [w.ws, w.post, null, null, 50]],
    ["portal_comments with a null limit", COMMENTS, (w: World) => [w.ws, w.post, w.version, null, null]],
    ["portal_comments with a zero limit", COMMENTS, (w: World) => [w.ws, w.post, w.version, null, 0]],
    ["portal_comments with a negative limit", COMMENTS, (w: World) => [w.ws, w.post, w.version, null, -1]],
    ["portal_has_open_comment with a null version", HAS_OPEN, (w: World) => [w.ws, w.post, null]],
    ["portal_media with a null profile", MEDIA, (w: World) => [w.ws, randomUUID(), null]],
    ["portal_undo with a null request", UNDO, (w: World) => [w.ws, null, requestId(), IP]],
    [
      "portal_undo with a short IP digest",
      UNDO,
      (w: World) => [w.ws, w.request, requestId(), Buffer.alloc(8)],
    ],
    [
      "portal_comment with a blank body",
      COMMENT,
      (w: World) => [w.ws, w.post, w.version, null, "  ", requestId(), IP],
    ],
  ] as const)("%s answers 22023", async (_title, sql, params) => {
    const w = await world(1);
    const answer = await asPortal(w, sql, params(w) as unknown[]);
    expect(answer.error?.code).toBe("22023");
  });
});
