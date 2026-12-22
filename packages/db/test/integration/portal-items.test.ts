import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import { plantContact, plantGrant, plantPortalPolicy } from "../support/portal-seed.js";

const t = approvalDb();

// What a grant lets a portal session read is decided in rows: an items grant names its versions when it is issued, a
// scope grant covers the requests that wait on its contact, and a new request adds its row for each live scope grant.
const ISSUE = "SELECT app.issue_portal_grant($1, $2, $3, $4::jsonb, $5, $6) AS id";
const SCHEDULE = `SELECT * FROM app.post_schedule($1, $2, NULL, '2099-07-01 10:00', 'UTC',
  '2099-07-01T10:00:00Z', false, $3, NULL)`;
const FAR = () => new Date(Date.now() + 14 * 86_400_000).toISOString();
const digest = (text: string) => createHash("sha256").update(`${text}-${randomUUID()}`).digest();

const issue = (ws: string, contact: string, scope: string, items: unknown) => {
  const named = items === null ? null : JSON.stringify(items);
  return t.exec(seat(U.admin, ws), ISSUE, [ws, contact, scope, named, digest("t"), FAR()]);
};
const itemsOf = (grant: unknown) =>
  t.rows(
    `SELECT post_id, version_id, revoked_at IS NULL AS live,
       expires_at = (SELECT expires_at FROM app.portal_grants WHERE id = $1) AS same_expiry
     FROM app.client_review_items WHERE grant_id = $1 ORDER BY post_id, version_id`,
    [grant],
  );

async function contactWithPost(): Promise<{
  ws: string;
  contact: string;
  planted: Awaited<ReturnType<typeof plantPost>>;
}> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    return { ws, contact: await plantContact(client, ws), planted: await plantPost(client, ws) };
  });
}

describe("an items grant at issue", () => {
  it("gets one item row for each named version, with the expiry of the grant", async () => {
    const { ws, contact, first, second } = await t.admin(async (client) => {
      const made = await freshWorkspace(client);
      return {
        ws: made,
        contact: await plantContact(client, made),
        first: await plantPost(client, made),
        second: await plantPost(client, made),
      };
    });
    const named = [first, second].map((p) => ({ post_id: p.post, version_id: p.version }));
    const issued = await issue(ws, contact, "items", named);
    expect(issued.error).toBeUndefined();
    const expected = [first, second]
      .map((p) => ({ post_id: p.post, version_id: p.version, live: true, same_expiry: true }))
      .sort((a, b) => a.post_id.localeCompare(b.post_id));
    expect(await itemsOf(issued.rows[0]?.id)).toEqual(expected);
  });

  it.each([
    ["a post that does not exist", "missing", "42501"],
    ["no items at all", "empty", "22023"],
    ["items on a scope grant", "scope", "22023"],
    ["an item whose post id is not a uuid", "malformed", "22023"],
    ["an item that is not an object", "scalar", "22023"],
  ])("refuses %s and writes no grant", async (_title, flaw, code) => {
    const { ws, contact, planted } = await contactWithPost();
    const named = [{ post_id: planted.post, version_id: planted.version }];
    const [scope, items] = {
      missing: ["items", [{ post_id: randomUUID(), version_id: randomUUID() }]],
      empty: ["items", []],
      scope: ["workspace_review_scope", named],
      malformed: ["items", [{ post_id: "not-a-uuid", version_id: planted.version }]],
      scalar: ["items", [1]],
    }[flaw as "missing" | "empty" | "scope" | "malformed" | "scalar"] as [string, unknown];
    expect((await issue(ws, contact, scope, items)).error?.code).toBe(code);
    const grants = await t.rows("SELECT 1 FROM app.portal_grants WHERE portal_contact_id = $1", [contact]);
    expect(grants).toEqual([]);
  });

  it("revokes the contact's older live grant and its rows", async () => {
    const { ws, contact, planted } = await contactWithPost();
    await t.admin((client) =>
      plantGrant(client, ws, contact, { items: [{ post: planted.post, version: planted.version }] }),
    );
    const issued = await issue(ws, contact, "items", [
      { post_id: planted.post, version_id: planted.version },
    ]);
    expect(issued.error).toBeUndefined();
    const states = await t.rows(
      `SELECT g.id = $2 AS is_new, g.revoked_at IS NULL AS live,
         (SELECT bool_and(i.revoked_at IS NULL) FROM app.client_review_items i WHERE i.grant_id = g.id) AS rows_live
       FROM app.portal_grants g WHERE g.portal_contact_id = $1 ORDER BY is_new`,
      [contact, issued.rows[0]?.id],
    );
    expect(states).toEqual([
      { is_new: false, live: false, rows_live: false },
      { is_new: true, live: true, rows_live: true },
    ]);
  });
});

describe("an issue with inputs that cannot make a grant", () => {
  const MISSING = [
    ["a missing workspace", 0],
    ["a missing contact", 1],
    ["a missing scope", 2],
    ["a missing token digest", 4],
    ["a missing expiry", 5],
  ] as const;

  it.each(MISSING)("answers 22023 for %s and writes no grant", async (_title, at) => {
    const { ws, contact, planted } = await contactWithPost();
    const named = JSON.stringify([{ post_id: planted.post, version_id: planted.version }]);
    const params: unknown[] = [ws, contact, "items", named, digest("t"), FAR()];
    params[at] = null;
    const answer = await t.exec(seat(U.admin, ws), ISSUE, params);
    expect(answer.error?.code).toBe("22023");
    const grants = await t.rows("SELECT 1 FROM app.portal_grants WHERE portal_contact_id = $1", [contact]);
    expect(grants).toEqual([]);
  });

  it("answers a conflict, not a bare unique violation, for a token digest already in use", async () => {
    const { ws, contact, planted } = await contactWithPost();
    const other = await t.admin((client) => plantContact(client, ws));
    const held = await t.admin((client) =>
      plantGrant(client, ws, other, { items: [{ post: planted.post, version: planted.version }] }),
    );
    const used = (await t.rows("SELECT token_hash FROM app.portal_grants WHERE id = $1", [held.grant]))[0]
      ?.token_hash;
    const named = JSON.stringify([{ post_id: planted.post, version_id: planted.version }]);
    const answer = await t.exec(seat(U.admin, ws), ISSUE, [ws, contact, "items", named, used, FAR()]);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH409", "portal: token_reused"]);
  });
});

interface Scope {
  ws: string;
  contact: string;
  waiting: { post: string; version: string };
}
async function scopeWorld(): Promise<Scope> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const contact = await plantContact(client, ws);
    const other = await plantContact(client, ws);
    const mine = await plantPortalPolicy(client, ws, [contact]);
    const planted = await plantPost(client, ws);
    await plantRequest(client, ws, { planted, policy: mine.policy, plan: mine.plan });
    // A request waiting on someone else's step, and one that is no longer open.
    const away = await plantPost(client, ws);
    const theirs = [{ step_no: 1, kind: "portal", min_approvals: 1, contacts: [other] }];
    await plantRequest(client, ws, {
      planted: away,
      policy: mine.policy,
      plan: theirs as never,
      kind: "edit",
    });
    const done = await plantPost(client, ws);
    const closed = await plantRequest(client, ws, {
      planted: done,
      policy: mine.policy,
      plan: mine.plan,
      kind: "delete",
    });
    await client.query("UPDATE app.approval_requests SET state = 'withdrawn' WHERE id = $1", [closed]);
    return { ws, contact, waiting: { post: planted.post, version: planted.version } };
  });
}

describe("a scope grant at issue", () => {
  it("covers the requests that wait on its contact and no others", async () => {
    const s = await scopeWorld();
    const issued = await issue(s.ws, s.contact, "workspace_review_scope", null);
    expect(issued.error).toBeUndefined();
    const rows = await itemsOf(issued.rows[0]?.id);
    expect(rows.map((row) => [row.post_id, row.version_id])).toEqual([[s.waiting.post, s.waiting.version]]);
  });
});

describe("a submit and the scope grants", () => {
  type Kind = "live" | "revoked" | "expired" | "items" | "other";
  async function submitWorld(extra: (client: Client, ws: string, contact: string) => Promise<void>) {
    return t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const contact = await plantContact(client, ws);
      await plantPortalPolicy(client, ws, [contact]);
      await markNeedsApproval(client, ws, U.editor);
      const channel = await plantChannel(client, ws);
      const planted = await plantPost(client, ws, { state: "draft", channels: [channel] });
      await extra(client, ws, contact);
      return { ws, planted };
    });
  }
  const cases: [string, Kind][] = [
    ["adds a row for a live scope grant of the contact", "live"],
    ["adds none for a revoked scope grant", "revoked"],
    ["adds none for an expired scope grant", "expired"],
    ["adds none for an items grant", "items"],
    ["adds none for a scope grant of a contact the step does not list", "other"],
  ];
  it.each(cases)("%s", async (_title, kind) => {
    let grant: string | undefined;
    const w = await submitWorld(async (client, ws, contact) => {
      const holder = kind === "other" ? await plantContact(client, ws) : contact;
      const state = kind === "revoked" || kind === "expired" ? kind : "live";
      const scope = kind === "items" ? "items" : "workspace_review_scope";
      grant = (await plantGrant(client, ws, holder, { scope, state })).grant;
    });
    const submitted = await t.exec(seat(U.editor, w.ws), SCHEDULE, [w.ws, w.planted.post, w.planted.version]);
    expect(submitted.error).toBeUndefined();
    const rows = await itemsOf(grant);
    expect(rows.map((row) => [row.post_id, row.version_id, row.live])).toEqual(
      kind === "live" ? [[w.planted.post, w.planted.version, true]] : [],
    );
  });
});
