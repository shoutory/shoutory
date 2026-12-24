import { randomBytes } from "node:crypto";
import type { Client, PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  markAsked,
  markNeedsApproval,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { plantRole, plantUser } from "../support/custom-roles-seed.js";
import { jobAs, SQL, subjectHmac } from "../support/erasure-seed.js";
import { U } from "../support/members-seed.js";
import {
  PORTAL_DECIDE,
  plantContact,
  plantPortalPolicy,
  portalCtx,
  portalDecideParams,
  portalExec,
} from "../support/portal-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// The review links a member copies by hand: who they stand for, when they stop, and what they may never decide.
const t = approvalDb();

const ISSUE =
  "SELECT app.issue_portal_grant($1, $2, 'workspace_review_scope', NULL, $3, now() + interval '14 days', $4) AS id";
const SET = "SELECT app.portal_handed_links_set($1, $2, $3, $4)";
const OPEN = "SELECT * FROM app.portal_open($1, $2, NULL, $3, $4, false)";
const NEW_LINK = "SELECT * FROM app.portal_request_new_link($1, $2, $3, $4)";
const VIEW = "SELECT app.portal_review_view($1, $2) AS view";
const UNDO = "SELECT app.portal_undo($1, $2, $3, $4) AS state";
const STOPPED = `SELECT (handed AND NOT app.portal_maker_ok(workspace_id, created_by)) AS stopped
  FROM app.portal_grants WHERE workspace_id = $1 AND id = $2`;
const job = (purpose: string, ws: string): TenantCtx => ({
  principalKind: "job",
  principalId: U.outsider,
  jobPurpose: purpose,
  workspaceIds: [ws],
});

interface World {
  ws: string;
  maker: string;
  contacts: string[];
  posts: { post: string; request: string }[];
}

type Writer = "asked" | "author" | "saver" | "agent";

/** A post sent for approval in which the maker had the part `writer` names. */
async function written(client: Client, ws: string, maker: string, writer: Writer) {
  const planted = await plantPost(client, ws, {
    author: writer === "author" || writer === "asked" ? maker : U.editor,
    editedBy: writer === "saver" ? maker : undefined,
  });
  if (writer === "agent") {
    const { key } = await plantAgent(client, { ws, createdBy: maker, policy: { mode: "supervised" } });
    await makeAgentPost(client, planted.post, key);
  }
  if (writer === "asked") await markAsked(client, planted.post, maker);
  return planted;
}

/** A workspace with the switch on, a maker who holds `portal.manage` and no admin code, and two contacts. */
async function world(writers: Writer[], o: { marked?: boolean } = {}): Promise<World> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    await client.query("UPDATE app.workspaces SET portal_handed_links = true WHERE id = $1", [ws]);
    const maker = (await plantUser(client, "maker")).id;
    const role = await plantRole(client, ws, ["posts.view", "posts.edit", "portal.manage"]);
    await client.query(
      "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
      [ws, maker, role.id],
    );
    if (o.marked) await markNeedsApproval(client, ws, maker);
    const contacts = [await plantContact(client, ws), await plantContact(client, ws)];
    const { policy, plan } = await plantPortalPolicy(client, ws, contacts);
    const posts = [];
    for (const writer of writers) {
      const planted = await written(client, ws, maker, writer);
      const request = await plantRequest(client, ws, { planted, policy, plan });
      posts.push({ post: planted.post, request });
    }
    return { ws, maker, contacts, posts };
  });
}

interface Link {
  grant: string;
  token: Buffer;
}

/** A link made by the real definer, by `who`; handed unless it says mailed. */
async function link(w: World, who = w.maker, at = 0, handed = true): Promise<Link> {
  const token = randomBytes(32);
  const made = await t.exec(seat(who, w.ws), ISSUE, [w.ws, w.contacts[at], token, handed]);
  if (made.error) throw new Error(made.error.message);
  return { grant: made.rows[0]?.id as string, token };
}

const open = async (w: World, made: Link): Promise<{ outcome: string; device: Buffer }> => {
  const device = randomBytes(32);
  const found = await t.exec(job("portal_open", w.ws), OPEN, [made.token, device, requestId(), IP]);
  return { outcome: found.rows[0]?.outcome as string, device };
};

const session = async (w: World, device: Buffer) =>
  (await t.exec(job("portal_context", w.ws), "SELECT * FROM app.portal_context($1)", [device])).rows.length;

const portal = (w: World, grant: string, sql: string, params: unknown[]) =>
  portalExec(t.pool("app"), portalCtx(w.ws, grant), "review", sql, params);

const decide = (w: World, grant: string, at = 0, decision = "approve") =>
  portal(
    w,
    grant,
    PORTAL_DECIDE,
    portalDecideParams(
      w.ws,
      w.posts[at]?.request as string,
      FACTS,
      requestId(),
      IP,
      decision,
      decision === "approve" ? null : "please change it",
    ),
  );

const viewOf = async (w: World, grant: string, at = 0) =>
  (await portal(w, grant, VIEW, [w.ws, w.posts[at]?.request])).rows[0]?.view as
    | { can_decide: boolean; decide_reason: string | null }
    | undefined;

const outcomeOf = (answer: { rows: Record<string, unknown>[]; error?: { message?: string } | undefined }) =>
  answer.error?.message?.replace(/^(approval|portal): /, "") ?? answer.rows[0]?.outcome;

describe("a maker who needs another person's approval", () => {
  it.each<[string, Writer, boolean]>([
    ["the marked author", "author", true],
    ["the marked saver", "saver", true],
    ["the author behind a supervised agent", "agent", false],
  ])(
    "cannot decide through their handed link as %s; a colleague's and a mailed one can",
    async (_l, writer, marked) => {
      const w = await world([writer, writer, "author"], { marked });
      // The third post is one the maker has no part in.
      await t.rows("UPDATE app.posts SET author_id = $2 WHERE id = $1", [w.posts[2]?.post, U.editor]);
      await t.rows("UPDATE app.post_versions SET created_by = $2 WHERE post_id = $1", [
        w.posts[2]?.post,
        U.editor,
      ]);
      const own = await link(w);
      expect(await viewOf(w, own.grant)).toMatchObject({ can_decide: false, decide_reason: "own_post" });
      for (const decision of ["approve", "request_changes"]) {
        expect(outcomeOf(await decide(w, own.grant, 0, decision))).toBe("self_approval_forbidden");
      }
      expect(outcomeOf(await decide(w, own.grant, 2))).toBe("approved");
      const colleague = await link(w, U.admin, 1);
      expect(outcomeOf(await decide(w, colleague.grant, 0))).toBe("approved");
      const mailed = await link(w, w.maker, 0, false);
      expect(outcomeOf(await decide(w, mailed.grant, 1))).toBe("approved");
    },
  );

  it("an Owner decides their own post, which they sent for approval, and the record names them", async () => {
    const w = await world(["author"]);
    await t.admin(async (client: Client) => {
      await client.query("UPDATE app.posts SET author_id = $2 WHERE id = $1", [w.posts[0]?.post, U.owner]);
      await markAsked(client, w.posts[0]?.post as string, U.owner);
    });
    const own = await link(w, U.owner);
    expect(await viewOf(w, own.grant)).toMatchObject({ can_decide: true, decide_reason: null });
    expect(outcomeOf(await decide(w, own.grant))).toBe("approved");
    expect(
      await t.rows("SELECT handed_by FROM app.approval_decisions WHERE request_id = $1", [
        w.posts[0]?.request,
      ]),
    ).toEqual([{ handed_by: U.owner }]);
  });
});

const roleKey = "(SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor')";
const LOSSES: [string, (client: Client, w: World) => Promise<unknown>][] = [
  [
    "removed",
    (c, w) =>
      c.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [w.ws, w.maker]),
  ],
  [
    "moved to a role without portal.manage",
    (c, w) =>
      c.query(
        `UPDATE app.workspace_members SET role_id = ${roleKey} WHERE workspace_id = $1 AND user_id = $2`,
        [w.ws, w.maker],
      ),
  ],
  ["suspended", (c, w) => c.query('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [w.maker])],
  [
    "erased",
    async (c, w) => {
      await c.query("DELETE FROM app.workspace_members WHERE user_id = $1", [w.maker]);
      await c.query('DELETE FROM auth."user" WHERE id = $1', [w.maker]);
    },
  ],
];

describe("a handed link whose maker may no longer make one", () => {
  it.each(LOSSES)("stops when the maker is %s", async (_label, lose) => {
    const w = await world(["author"]);
    await t.rows("UPDATE app.posts SET author_id = $2 WHERE id = $1", [w.posts[0]?.post, U.editor]);
    const handed = await link(w);
    const read = await open(w, handed);
    expect([read.outcome, await session(w, read.device)]).toEqual(["opened", 1]);
    const mailed = await link(w, w.maker, 1, false);
    await t.admin((c) => lose(c, w));
    expect(await session(w, read.device)).toBe(0);
    expect((await viewOf(w, handed.grant)) ?? "refused").toBe("refused");
    expect((await decide(w, handed.grant)).error?.code).toBe("42501");
    expect((await t.exec(seat(U.owner, w.ws), STOPPED, [w.ws, handed.grant])).rows).toEqual([
      { stopped: true },
    ]);
    const renewed = await t.exec(job("portal_link", w.ws), NEW_LINK, [
      handed.token,
      randomBytes(32),
      requestId(),
      IP,
    ]);
    expect(renewed.rows).toHaveLength(1);
    expect((await open(w, mailed)).outcome).toBe("opened");
  });

  it("an unopened one does not open", async () => {
    const w = await world(["author"]);
    const unopened = await link(w);
    await t.rows("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
      w.ws,
      w.maker,
    ]);
    expect((await open(w, unopened)).outcome).toBe("dead");
  });
});

describe("the switch going off", () => {
  const off = (w: World) => t.exec(seat(U.owner, w.ws), SET, [w.ws, false, requestId(), IP]);

  it("ends an unopened and an opened handed link, and a mailed one still opens", async () => {
    const w = await world(["author"]);
    const unopened = await link(w, w.maker, 0);
    const opened = await link(w, w.maker, 1);
    const read = await open(w, opened);
    expect((await off(w)).error).toBeUndefined();
    expect((await open(w, unopened)).outcome).toBe("dead");
    expect(await session(w, read.device)).toBe(0);
    const mailed = await link(w, w.maker, 0, false);
    expect((await open(w, mailed)).outcome).toBe("opened");
    expect(
      await t.rows(
        "SELECT action, metadata FROM app.audit_logs WHERE workspace_id = $1 AND action LIKE 'portal.handed%'",
        [w.ws],
      ),
    ).toEqual([{ action: "portal.handed_links_off", metadata: { ended: 2 } }]);
    const refused = await t.exec(seat(w.maker, w.ws), ISSUE, [w.ws, w.contacts[0], randomBytes(32), true]);
    expect(refused.error?.message).toBe("portal: handed_links_off");
  });
});

/** A review session of `made` and the switch going off, each in its own transaction, the first one holding. */
async function race(
  w: World,
  made: Link,
  first: "act" | "off",
  act: (client: PoolClient) => Promise<unknown>,
) {
  const owner = await openTx(t.pool("app"), seat(U.owner, w.ws));
  const other = await openTx(t.pool("app"), { ...portalCtx(w.ws, made.grant), portalLinkKind: "review" });
  const turnOff = () => owner.query(SET, [w.ws, false, requestId(), IP]);
  const acts = () => act(other);
  const [one, two] = first === "off" ? [owner, other] : [other, owner];
  const runs = first === "off" ? [turnOff, acts] : [acts, turnOff];
  const outcome = await holdThenRace(t.rows, one, two, (_c, n) => (runs[n - 1] as () => Promise<unknown>)());
  return (outcome.secondError as Error | undefined)?.message;
}

/** A post the maker has no part in, and the maker's handed link to it. */
async function handedWorld() {
  const w = await world(["author"]);
  await t.rows("UPDATE app.posts SET author_id = $2 WHERE id = $1", [w.posts[0]?.post, U.editor]);
  return { w, made: await link(w) };
}

async function decidingRace(first: "act" | "off") {
  const { w, made } = await handedWorld();
  const error = await race(w, made, first, (client) =>
    client.query(
      PORTAL_DECIDE,
      portalDecideParams(w.ws, w.posts[0]?.request as string, FACTS, requestId(), IP),
    ),
  );
  return { w, error };
}

describe("the switch going off beside another act", () => {
  it("a decision that committed first stands", async () => {
    const { w, error } = await decidingRace("act");
    expect(error).toBeUndefined();
    expect(
      await t.rows("SELECT decision FROM app.approval_decisions WHERE request_id = $1", [
        w.posts[0]?.request,
      ]),
    ).toEqual([{ decision: "approve" }]);
  });

  it("a decision after the switch went off does nothing", async () => {
    const { w, error } = await decidingRace("off");
    expect(error).toBe("portal: refused");
    expect(
      await t.rows("SELECT 1 FROM app.approval_decisions WHERE request_id = $1", [w.posts[0]?.request]),
    ).toEqual([]);
  });

  it("an undo after the switch went off does nothing, and one before it stands", async () => {
    const undone = async (first: "act" | "off") => {
      const { w, made } = await handedWorld();
      expect(outcomeOf(await decide(w, made.grant))).toBe("approved");
      const error = await race(w, made, first, (client) =>
        client.query(UNDO, [w.ws, w.posts[0]?.request, requestId(), IP]),
      );
      const rows = await t.rows(
        "SELECT decision FROM app.approval_decisions WHERE request_id = $1 ORDER BY created_at",
        [w.posts[0]?.request],
      );
      return [error ?? "", rows.map((row) => row.decision)];
    };
    expect(await undone("off")).toEqual(["portal: refused", ["approve"]]);
    expect(await undone("act")).toEqual(["", ["approve", "undone"]]);
  });

  it("a make that waits on the switch going off is refused", async () => {
    const w = await world(["author"]);
    const owner = await openTx(t.pool("app"), seat(U.owner, w.ws));
    const maker = await openTx(t.pool("app"), seat(w.maker, w.ws));
    const outcome = await holdThenRace(t.rows, owner, maker, (client, n) =>
      n === 1
        ? client.query(SET, [w.ws, false, requestId(), IP])
        : client.query(ISSUE, [w.ws, w.contacts[0], randomBytes(32), true]),
    );
    expect((outcome.secondError as Error | undefined)?.message).toBe("portal: handed_links_off");
  });
});

/** Every place that keeps who handed over the link of the first post's decision. */
const recordOf = async (w: World) => ({
  decision: (
    await t.rows("SELECT handed_by FROM app.approval_decisions WHERE request_id = $1", [w.posts[0]?.request])
  )[0]?.handed_by,
  audit: (
    await t.rows(
      "SELECT metadata ->> 'handed_by' AS by FROM app.audit_logs WHERE action = 'approval.decided' AND resource_id = $1",
      [w.posts[0]?.request],
    )
  )[0]?.by,
  event: (
    await t.rows(
      "SELECT payload ->> 'handed_by' AS by FROM app.outbox WHERE type = 'approval.decided' AND payload ->> 'request_id' = $1",
      [w.posts[0]?.request],
    )
  )[0]?.by,
  activity: (
    await t.exec(seat(U.viewer, w.ws), "SELECT * FROM app.post_activity($1, $2, now())", [
      w.ws,
      w.posts[0]?.post,
    ])
  ).rows.find((row) => row.action === "approval.decided"),
  view: (
    (
      await t.exec(seat(U.viewer, w.ws), "SELECT app.approval_request_view($1, $2) AS view", [
        w.ws,
        w.posts[0]?.request,
      ])
    ).rows[0]?.view as { decisions: Record<string, unknown>[] } | undefined
  )?.decisions[0],
});

const REPLACED: [string, (w: World, old: Link) => Promise<unknown>][] = [
  ["a new handed link", (w) => link(w)],
  ["a mailed Resend", (w) => link(w, w.maker, 0, false)],
  [
    "the client's own request for a new link",
    async (w, old) => {
      const renewed = await t.exec(job("portal_link", w.ws), NEW_LINK, [
        old.token,
        randomBytes(32),
        requestId(),
        IP,
      ]);
      expect(renewed.rows).toHaveLength(1);
    },
  ],
];

describe("a handed link that is replaced", () => {
  it.each(REPLACED)("ends, with its session, at %s", async (_way, replace) => {
    const w = await world(["author"]);
    const old = await link(w);
    const read = await open(w, old);
    expect([read.outcome, await session(w, read.device)]).toEqual(["opened", 1]);
    await replace(w, old);
    expect(await session(w, read.device)).toBe(0);
    expect((await open(w, old)).outcome).not.toBe("opened");
  });
});

describe("the record of a handed decision", () => {
  it("names who handed the link over, also after the client's contact is erased", async () => {
    const w = await world(["author"]);
    await t.rows("UPDATE app.posts SET author_id = $2 WHERE id = $1", [w.posts[0]?.post, U.editor]);
    const made = await link(w);
    expect(outcomeOf(await decide(w, made.grant))).toBe("approved");
    const contact = w.contacts[0] as string;
    const request = await t.exec(seat(U.owner, w.ws), SQL.requestErasure, [
      "portal_contact",
      contact,
      w.ws,
      requestId(),
      IP,
      subjectHmac(contact),
    ]);
    const erased = await t.exec(
      jobAs("erasure"),
      SQL.applyErasure,
      [request.rows[0]?.id, new Date()],
      "worker",
    );
    expect(erased.error).toBeUndefined();
    expect(await t.rows("SELECT 1 FROM app.portal_grants WHERE id = $1", [made.grant])).toEqual([]);
    const found = await recordOf(w);
    expect([found.decision, found.audit, found.event]).toEqual([w.maker, w.maker, w.maker]);
    expect(found.activity).toMatchObject({ actor_type: "client", handed: true, handed_name: "roles-maker" });
    expect(found.view).toMatchObject({
      client: true,
      handed_by: { name: "roles-maker", former_member: false },
    });
  });

  it("names nobody for a mailed link", async () => {
    const w = await world(["author"]);
    await t.rows("UPDATE app.posts SET author_id = $2 WHERE id = $1", [w.posts[0]?.post, U.editor]);
    const made = await link(w, w.maker, 0, false);
    expect(outcomeOf(await decide(w, made.grant))).toBe("approved");
    const found = await recordOf(w);
    expect([found.decision, found.audit, found.event]).toEqual([null, null, null]);
    expect(found.activity).toMatchObject({ handed: false, handed_name: null });
    expect(found.view).toMatchObject({ handed_by: null });
  });
});
