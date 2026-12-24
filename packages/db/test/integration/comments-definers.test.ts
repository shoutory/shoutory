import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantChannel,
  plantGrant,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { OB, U } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// The comment table and its definers: who can read and write what, who may change a visibility, and what applying a
// suggestion does under the post lock. Rows that must be seen are planted as the superuser.
const t = approvalDb();

const TEXT = "the quick brown fox";
const CANARY = "comment-canary-1";
const draftOf = (channel: string, text: string) => ({
  version: 1,
  draft: {
    variants: [
      { channel_id: channel, locale: null, post_type: "text", text, parts: [], settings: {}, media: [] },
    ],
  },
  resolved: { variants: [], media: {}, manifestDigest: {} },
});
const hashOf = () => Buffer.alloc(32, 7);
const codeOf = (sql: string, params: unknown[]) =>
  t.admin((client) =>
    client.query(sql, params).then(
      () => undefined,
      (error: { code?: string }) => error.code,
    ),
  );

interface Home {
  ws: string;
  post: string;
  version: string;
  variant: string;
  channel: string;
}
type Planting = { state?: "draft" | "scheduled"; status?: "archived" | "deleted" };
async function home(o: Planting = {}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channel = await plantChannel(client, ws);
    const planted = await plantPost(client, ws, { channels: [channel], state: o.state ?? "draft" });
    const variant = planted.variants[0] as string;
    await client.query("UPDATE app.post_versions SET snapshot = $2::jsonb WHERE id = $1", [
      planted.version,
      JSON.stringify(draftOf(channel, TEXT)),
    ]);
    await client.query('UPDATE app.post_variants SET "text" = $2 WHERE id = $1', [variant, TEXT]);
    if (o.status === "archived") {
      await client.query("UPDATE app.posts SET status = 'archived' WHERE id = $1", [planted.post]);
    }
    if (o.status === "deleted") {
      await client.query("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [planted.post]);
    }
    return { ws, post: planted.post, version: planted.version, variant, channel };
  });
}

const anchorOf = (h: Home, start: number, end: number, quote: string) => ({
  variant: { channel_id: h.channel, locale: null },
  start,
  end,
  quote,
});
const QUICK = (h: Home) => anchorOf(h, 4, 9, "quick");
// An absent value is SQL NULL, which JSON.stringify(null) would turn into the JSON value null.
const json = (value: object | null | undefined) => (value ? JSON.stringify(value) : null);

interface Plant {
  visibility?: string;
  author?: string;
  body?: string;
  anchor?: object | null;
  suggestion?: object | null;
  resolved?: boolean;
  version?: string;
}
const INSERT = `INSERT INTO app.content_comments (workspace_id, post_id, version_id, anchor, visibility, author_kind,
  author_id, body, suggestion, resolved_at)
  VALUES ($1, $2, $3, $4::jsonb, $5, 'member', $6, $7, $8::jsonb, CASE WHEN $9::boolean THEN now() END) RETURNING id`;
const plantParams = (h: Home, o: Plant) => [
  h.ws,
  h.post,
  o.version ?? h.version,
  json(o.anchor),
  o.visibility ?? "team",
  o.author ?? U.editor,
  o.body ?? "a comment",
  json(o.suggestion),
  o.resolved ?? false,
];
const plantComment = (h: Home, o: Plant = {}): Promise<string> =>
  t.admin(async (client) => (await client.query(INSERT, plantParams(h, o))).rows[0].id as string);
const suggestionOn = (h: Home, replacement = "slow") =>
  plantComment(h, { anchor: QUICK(h), suggestion: { replacement } });
const commentRow = async (id: string) =>
  (await t.rows("SELECT * FROM app.content_comments WHERE id = $1", [id]))[0];

const PORTAL = (ws: string): TenantCtx => ({
  principalKind: "portal",
  portalGrantId: randomUUID(),
  workspaceIds: [ws],
});
const JOB = (ws: string): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  workspaceIds: [ws],
  jobPurpose: "maintenance",
});
const SERVICE = (ws: string): TenantCtx => ({
  principalKind: "service",
  serviceKind: "api_key",
  principalId: randomUUID(),
  workspaceIds: [ws],
  writeWorkspaceId: ws,
});
const STRANGER = () => seat(U.bOwner, randomUUID());

const CREATE = "SELECT app.comment_create($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb) AS id";
const create = (ctx: TenantCtx, h: Home, o: Plant & { ws?: string } = {}) =>
  t.exec(ctx, CREATE, [
    o.ws ?? h.ws,
    h.post,
    o.version ?? h.version,
    json(o.anchor),
    o.visibility ?? "team",
    o.body ?? "a comment",
    json(o.suggestion),
  ]);
const VISIBILITY = "SELECT app.comment_set_visibility($1, $2, $3, $4, $5)";
const setVisibility = (ctx: TenantCtx, ws: string, comment: string, to: string) =>
  t.exec(ctx, VISIBILITY, [ws, comment, to, requestId(), IP]);
const RESOLVE = "SELECT app.comment_resolve($1, $2, $3)";
const resolve = (ctx: TenantCtx, ws: string, comment: string, resolved: boolean) =>
  t.exec(ctx, RESOLVE, [ws, comment, resolved]);
const APPLY = "SELECT * FROM app.apply_suggestion($1, $2, $3, $4::jsonb, $5)";
const applyParams = (h: Home, comment: string, expected: string, text = "the slow brown fox") => [
  h.ws,
  comment,
  expected,
  JSON.stringify(draftOf(h.channel, text)),
  hashOf(),
];
const apply = (ctx: TenantCtx, h: Home, comment: string, expected = h.version, text?: string) =>
  t.exec(ctx, APPLY, applyParams(h, comment, expected, text));
const versionsOf = (post: string) =>
  t.rows("SELECT id, version_no, kind FROM app.post_versions WHERE post_id = $1 ORDER BY version_no", [post]);

describe("the definers refuse a caller of another workspace", () => {
  it("workspace B creates, changes and resolves nothing of workspace A", async () => {
    const h = await home();
    const comment = await plantComment(h);
    const other = await t.admin(async (client) => {
      const ws = randomUUID();
      await client.query(
        "INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1::uuid, $2, $1::text, $1::text)",
        [ws, OB],
      );
      return ws;
    });
    const outsider = seat(U.bOwner, other);
    expect((await create(outsider, h)).error?.code).toBe("42501");
    expect((await create(outsider, h, { ws: other })).error?.code).toBe("42501");
    expect((await setVisibility(outsider, h.ws, comment, "client")).error?.code).toBe("42501");
    expect((await resolve(outsider, h.ws, comment, true)).error?.code).toBe("42501");
    expect((await commentRow(comment))?.visibility).toBe("team");
  });
});

describe("what the keys of the table allow", () => {
  it("a foreign post or version id is refused by the composite foreign key", async () => {
    const a = await home();
    const b = await home();
    const insert = (post: string, version: string) =>
      codeOf(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, author_kind, author_id, body)
         VALUES ($1, $2, $3, 'member', $4, 'x')`,
        [a.ws, post, version, U.editor],
      );
    expect(await insert(b.post, b.version)).toBe("23503");
    expect(await insert(a.post, b.version)).toBe("23503");
    expect(await insert(a.post, a.version)).toBeUndefined();
  });
});

describe("the table's own bounds", () => {
  it.each([
    ["an empty body", { body: "" }],
    ["a body over 2000 characters", { body: "a".repeat(2001) }],
    ["a suggestion with no anchor", { anchor: null, suggestion: { replacement: "x" } }],
    ["an unknown visibility", { visibility: "public" }],
  ])("refuses %s", async (_name, change) => {
    const h = await home();
    const refused = await t.admin((client) =>
      client.query(INSERT, plantParams(h, { anchor: QUICK(h), ...change })).then(
        () => undefined,
        (error: { code?: string }) => error.code,
      ),
    );
    expect(refused).toBe("23514");
  });

  it("refuses an applied version on a comment that is not a suggestion", async () => {
    const h = await home();
    const refused = await codeOf(
      `INSERT INTO app.content_comments (workspace_id, post_id, version_id, author_kind, author_id, body,
         applied_version_id)
       VALUES ($1, $2, $3, 'member', $4, 'x', $3)`,
      [h.ws, h.post, h.version, U.editor],
    );
    expect(refused).toBe("23514");
  });
});

describe("comment_create is capped per version", () => {
  it("passes at 199, refuses the 201st, and counts team notes and resolved comments", async () => {
    const h = await home();
    await t.admin((client) =>
      client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body, resolved_at)
         SELECT $1, $2, $3, CASE WHEN g % 3 = 0 THEN 'team' ELSE 'client' END, 'member', $4, 'note ' || g,
           CASE WHEN g % 5 = 0 THEN now() END FROM generate_series(1, 199) AS g`,
        [h.ws, h.post, h.version, U.editor],
      ),
    );
    const at199 = await create(seat(U.editor, h.ws), h, {});
    const refused = await create(seat(U.editor, h.ws), h, {});
    const stored = await t.rows("SELECT count(*)::int AS n FROM app.content_comments WHERE version_id = $1", [
      h.version,
    ]);
    expect([at199.error, refused.error?.code, refused.error?.message, stored]).toEqual([
      undefined,
      "53400",
      "comment: comment_cap",
      [{ n: 200 }],
    ]);
  });
});

describe("what visitors of a preview link wrote and the cap", () => {
  it("leaves the team's comments open however many a link has taken", async () => {
    const h = await home();
    await t.admin((client) =>
      client.query(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id,
           body, author_name)
         SELECT $1, $2, $3, 'team', 'share', $4, 'visit ' || g, 'A Visitor' FROM generate_series(1, 200) AS g`,
        [h.ws, h.post, h.version, U.editor],
      ),
    );
    expect((await create(seat(U.editor, h.ws), h, {})).error).toBeUndefined();
  });
});

describe("comment_create", () => {
  it.each([
    ["an owner", U.owner],
    ["an editor", U.editor],
    ["an approver", U.approver],
    ["a viewer", U.viewer],
  ])("%s writes a team-only comment as the caller", async (_who, user) => {
    const h = await home();
    const made = await create(seat(user, h.ws), h, { anchor: QUICK(h), body: "reads well" });
    expect(made.error).toBeUndefined();
    expect(await commentRow(made.rows[0]?.id as string)).toMatchObject({
      workspace_id: h.ws,
      post_id: h.post,
      version_id: h.version,
      visibility: "team",
      author_kind: "member",
      author_id: user,
      resolved_at: null,
      applied_version_id: null,
    });
  });

  it.each([
    ["an editor", U.editor],
    ["a viewer", U.viewer],
  ])("%s writes a client-visible comment, and its author is the caller", async (_who, user) => {
    const h = await home();
    const made = await create(seat(user, h.ws), h, { visibility: "client" });
    expect(made.error).toBeUndefined();
    expect(await commentRow(made.rows[0]?.id as string)).toMatchObject({
      visibility: "client",
      author_kind: "member",
      author_id: user,
    });
  });

  it.each([
    ["a portal principal", PORTAL],
    ["a service principal", SERVICE],
    ["a job", JOB],
    ["a member of another workspace", STRANGER],
  ])("refuses %s", async (_who, ctx) => {
    const h = await home();
    expect((await create(ctx(h.ws), h)).error?.code).toBe("42501");
    expect(await t.rows("SELECT 1 FROM app.content_comments WHERE post_id = $1", [h.post])).toEqual([]);
  });

  it("refuses a deleted post, takes an archived one, and refuses a version of another post", async () => {
    const deleted = await home({ status: "deleted" });
    expect((await create(seat(U.editor, deleted.ws), deleted)).error?.code).toBe("42501");
    const archived = await home({ status: "archived" });
    expect((await create(seat(U.editor, archived.ws), archived)).error).toBeUndefined();
    const [a, b] = [await home(), await home()];
    expect((await create(seat(U.editor, a.ws), a, { version: b.version })).error).toBeDefined();
  });
});

describe("changing who can see a comment", () => {
  const audits = (ws: string) =>
    t.rows(
      `SELECT resource_kind, resource_id, metadata FROM app.audit_logs
       WHERE workspace_id = $1 AND action = 'comment.visibility_changed'`,
      [ws],
    );

  it.each([
    ["the author, an editor", U.editor, U.editor, "team", "client"],
    ["an admin who is not the author", U.admin, U.editor, "team", "client"],
    ["an owner who is not the author", U.owner, U.editor, "team", "client"],
    ["an organization admin with no member row", U.orgAdmin, U.editor, "team", "client"],
    ["the author, a viewer", U.viewer, U.viewer, "team", "client"],
    ["an admin, back to team only", U.admin, U.editor, "client", "team"],
    ["the author, back to team only", U.editor, U.editor, "client", "team"],
  ])("%s changes it and writes one audit row", async (_who, user, author, from, to) => {
    const h = await home();
    const comment = await plantComment(h, { visibility: from, author, body: CANARY });
    const answer = await setVisibility(seat(user, h.ws), h.ws, comment, to);
    expect(answer.error).toBeUndefined();
    expect((await commentRow(comment))?.visibility).toBe(to);
    const rows = await audits(h.ws);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ resource_kind: "comment", resource_id: comment });
    const metadata = JSON.stringify(rows[0]?.metadata);
    for (const kept of [comment, from, to]) expect(metadata).toContain(kept);
    expect(metadata).not.toContain(CANARY);
  });

  it.each([
    ["an editor who is not the author", U.editor, "team", "client"],
    ["an approver who is not the author", U.approver, "team", "client"],
    ["an editor who is not the author, back to team only", U.editor, "client", "team"],
  ])("refuses %s and changes nothing", async (_who, user, from, to) => {
    const h = await home();
    const comment = await plantComment(h, { visibility: from, author: U.viewer });
    const answer = await setVisibility(seat(user, h.ws), h.ws, comment, to);
    expect(answer.error?.code).toBe("SH403");
    expect((await commentRow(comment))?.visibility).toBe(from);
    expect(await audits(h.ws)).toEqual([]);
  });

  it.each([
    ["a portal principal", PORTAL],
    ["a job", JOB],
    ["a non-member", STRANGER],
  ])("refuses %s", async (_who, ctx) => {
    const h = await home();
    const comment = await plantComment(h);
    expect((await setVisibility(ctx(h.ws), h.ws, comment, "client")).error?.code).toBe("42501");
    expect((await commentRow(comment))?.visibility).toBe("team");
  });
});

describe("changing visibility with no value", () => {
  it("is refused, so a null never passes as unchanged", async () => {
    const h = await home();
    const comment = await plantComment(h, { author: U.editor });
    const answer = await t.exec(seat(U.editor, h.ws), VISIBILITY, [h.ws, comment, null, requestId(), IP]);
    expect(answer.error).toBeDefined();
    expect((await commentRow(comment))?.visibility).toBe("team");
  });
});

describe("resolving and reopening", () => {
  it.each([
    ["a viewer", U.viewer],
    ["an approver", U.approver],
    ["an editor", U.editor],
  ])("%s resolves a comment and reopens it", async (_who, user) => {
    const h = await home();
    const comment = await plantComment(h);
    expect((await resolve(seat(user, h.ws), h.ws, comment, true)).error).toBeUndefined();
    expect((await commentRow(comment))?.resolved_at).not.toBeNull();
    expect((await resolve(seat(user, h.ws), h.ws, comment, false)).error).toBeUndefined();
    expect((await commentRow(comment))?.resolved_at).toBeNull();
  });

  it.each([
    ["a portal principal", PORTAL],
    ["a service principal", SERVICE],
    ["a non-member", STRANGER],
  ])("refuses %s", async (_who, ctx) => {
    const h = await home();
    const comment = await plantComment(h);
    expect((await resolve(ctx(h.ws), h.ws, comment, true)).error?.code).toBe("42501");
    expect((await commentRow(comment))?.resolved_at).toBeNull();
  });
});

// A scheduled post whose variant holds a live approval grant on the frozen version.
async function covered(): Promise<{ h: Home; grant: string }> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channel = await plantChannel(client, ws);
    const planted = await plantPost(client, ws, { channels: [channel], state: "scheduled" });
    const variant = planted.variants[0] as string;
    await client.query("UPDATE app.post_versions SET snapshot = $2::jsonb WHERE id = $1", [
      planted.version,
      JSON.stringify(draftOf(channel, TEXT)),
    ]);
    await client.query('UPDATE app.post_variants SET "text" = $2 WHERE id = $1', [variant, TEXT]);
    const { policy, plan } = await plantPolicy(client, ws);
    const request = await plantRequest(client, ws, { planted, policy, plan, state: "approved" });
    const grant = await plantGrant(client, ws, { request, variant });
    return { h: { ws, post: planted.post, version: planted.version, variant, channel }, grant };
  });
}
const revokedAt = async (grant: string) =>
  (await t.rows("SELECT revoked_at FROM app.approval_grants WHERE id = $1", [grant]))[0]?.revoked_at;
const SCHEDULE = `SELECT * FROM app.post_schedule($1, $2, NULL, '2099-07-01 10:00', 'UTC', '2099-07-01T10:00:00Z',
  false, $3, NULL)`;

describe("applying a suggestion to a covered post", () => {
  it("writes a new version, returns the variant as a pending change and leaves the frozen version and its live grant unchanged; the next schedule revokes the grant", async () => {
    const { h, grant } = await covered();
    const comment = await suggestionOn(h);
    const done = await apply(seat(U.editor, h.ws), h, comment);
    expect(done.error).toBeUndefined();
    expect(done.rows[0]).toMatchObject({ outcome: "ok", pending_changes: [h.variant] });
    const created = done.rows[0]?.version_id as string;
    const versions = await versionsOf(h.post);
    expect(versions).toHaveLength(2);
    expect(versions[1]).toMatchObject({ id: created, kind: "save" });
    const [stored] = await t.rows('SELECT frozen_version_id, "text" FROM app.post_variants WHERE id = $1', [
      h.variant,
    ]);
    expect(stored).toEqual({ frozen_version_id: h.version, text: "the slow brown fox" });
    expect(await revokedAt(grant)).toBeNull();
    expect(await commentRow(comment)).toMatchObject({ applied_version_id: created });
    expect((await commentRow(comment))?.resolved_at).not.toBeNull();

    const schedule = await t.exec(seat(U.editor, h.ws), SCHEDULE, [h.ws, h.post, created]);
    expect(schedule.error).toBeUndefined();
    expect(await revokedAt(grant)).not.toBeNull();
  });
});

describe("what an apply refuses", () => {
  const saveText = async (h: Home, text: string) =>
    (
      await t.exec(seat(U.editor, h.ws), "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)", [
        h.ws,
        h.post,
        h.version,
        JSON.stringify(draftOf(h.channel, text)),
        hashOf(),
      ])
    ).rows[0]?.version_id as string;

  it("refuses a suggestion on text that changed: the quote no longer sits at its range", async () => {
    const h = await home();
    const comment = await suggestionOn(h);
    const current = await saveText(h, `Note: ${TEXT}`);
    const moved = await apply(seat(U.editor, h.ws), h, comment, current, "Note: the slow brown fox");
    expect(moved.error).toMatchObject({ code: "SH409", message: expect.stringContaining("anchor_moved") });
    expect(await versionsOf(h.post)).toHaveLength(2);
    expect((await commentRow(comment))?.applied_version_id).toBeNull();
  });

  it("refuses a stale expected version and changes nothing", async () => {
    const h = await home();
    const comment = await suggestionOn(h);
    const current = await saveText(h, `${TEXT} again`);
    const stale = await apply(seat(U.editor, h.ws), h, comment, h.version);
    expect(stale.error).toBeUndefined();
    expect(stale.rows[0]).toMatchObject({ outcome: "stale", version_id: current });
    expect(await versionsOf(h.post)).toHaveLength(2);
    expect((await commentRow(comment))?.applied_version_id).toBeNull();
  });

  it("refuses a comment of another workspace", async () => {
    const h = await home();
    const comment = await suggestionOn(h);
    const other = await home();
    expect((await apply(seat(U.editor, other.ws), other, comment)).error?.code).toBe("42501");
    const crossed = await apply(seat(U.editor, other.ws), { ...h, ws: other.ws }, comment);
    expect(crossed.error?.code).toBe("42501");
    expect(await versionsOf(h.post)).toHaveLength(1);
  });

  it.each([
    ["a viewer", (ws: string) => seat(U.viewer, ws)],
    ["an approver", (ws: string) => seat(U.approver, ws)],
    ["a portal principal", PORTAL],
    ["a service principal", SERVICE],
    ["a job", JOB],
  ])("refuses %s", async (_who, ctx) => {
    const h = await home();
    const comment = await suggestionOn(h);
    expect((await apply(ctx(h.ws), h, comment)).error?.code).toBe("42501");
    expect(await versionsOf(h.post)).toHaveLength(1);
  });
});

describe("an apply that is not open to it", () => {
  const PLAIN = (h: Home) => plantComment(h, { anchor: QUICK(h) });
  const RESOLVED = (h: Home) =>
    plantComment(h, { anchor: QUICK(h), suggestion: { replacement: "slow" }, resolved: true });
  it.each([
    ["a comment that is not a suggestion", PLAIN],
    ["a resolved suggestion", RESOLVED],
  ])("answers a conflict for %s and writes no version", async (_name, plant) => {
    const h = await home();
    const comment = await plant(h);
    const answer = await apply(seat(U.editor, h.ws), h, comment);
    expect(answer.error).toMatchObject({
      code: "SH409",
      message: expect.stringContaining("not_open_suggestion"),
    });
    expect(await versionsOf(h.post)).toHaveLength(1);
  });

  it("answers a conflict for a post that is archived, and writes no version", async () => {
    const h = await home({ status: "archived" });
    const comment = await suggestionOn(h);
    expect((await apply(seat(U.editor, h.ws), h, comment)).error?.code).toBe("SH409");
    expect(await versionsOf(h.post)).toHaveLength(1);
    expect((await commentRow(comment))?.applied_version_id).toBeNull();
  });

  it("a second apply of the same suggestion gives one version and one conflict", async () => {
    const h = await home();
    const comment = await suggestionOn(h);
    expect((await apply(seat(U.editor, h.ws), h, comment)).error).toBeUndefined();
    expect((await apply(seat(U.editor, h.ws), h, comment)).error?.code).toBe("SH409");
    expect(await versionsOf(h.post)).toHaveLength(2);
  });

  it("two applies at the same time serialise on the post lock: one version, one conflict", async () => {
    const h = await home();
    const comment = await suggestionOn(h);
    const ctx = seat(U.editor, h.ws);
    const [first, second] = await Promise.all([openTx(t.pool("app"), ctx), openTx(t.pool("app"), ctx)]);
    const outcome = await holdThenRace(t.rows, first, second, (client) =>
      client.query(APPLY, applyParams(h, comment, h.version)),
    );
    expect(outcome.secondError).toMatchObject({ code: "SH409" });
    expect(await versionsOf(h.post)).toHaveLength(2);
    expect((await commentRow(comment))?.applied_version_id).not.toBeNull();
  });
});

describe("what leaves a post takes its comments with it", () => {
  it("deleting a post removes its comments and versions in one statement", async () => {
    const h = await home();
    await plantComment(h);
    await plantComment(h, { visibility: "client" });
    await t.admin(async (client) => {
      await client.query("DELETE FROM app.post_variants WHERE post_id = $1", [h.post]);
      await client.query("DELETE FROM app.posts WHERE id = $1", [h.post]);
    });
    const left = await t.rows(
      `SELECT (SELECT count(*) FROM app.content_comments WHERE post_id = $1)::int AS comments,
              (SELECT count(*) FROM app.post_versions WHERE post_id = $1)::int AS versions`,
      [h.post],
    );
    expect(left).toEqual([{ comments: 0, versions: 0 }]);
  });

  // Two autosave versions 90 days old; the post's current version is a later save.
  async function agedAutosaves(h: Home): Promise<[string, string]> {
    return t.admin(async (client) => {
      const snapshot = JSON.stringify(draftOf(h.channel, TEXT));
      const plant = async (no: number, kind: string, age: string) =>
        (
          await client.query(
            `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash,
               created_by, created_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, decode(repeat('ab', 32), 'hex'), $6, now() - $7::interval)
             RETURNING id`,
            [h.ws, h.post, no, kind, snapshot, U.editor, age],
          )
        ).rows[0].id as string;
      const named = await plant(2, "autosave", "90 days");
      const free = await plant(3, "autosave", "90 days");
      const head = await plant(4, "save", "0 days");
      await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [h.post, head]);
      return [named, free];
    });
  }

  it("purging old autosave versions leaves a version a comment names", async () => {
    const h = await home();
    const [named, free] = await agedAutosaves(h);
    await plantComment(h, { version: named });
    const purge = "SELECT * FROM app.purge_expired('app.post_versions_autosave')";
    const purged = await t.exec(JOB(h.ws), purge, [], "worker");
    expect(purged.error).toBeUndefined();
    const left = await t.rows("SELECT id FROM app.post_versions WHERE id = ANY($1::uuid[])", [[named, free]]);
    expect(left.map((row) => row.id)).toEqual([named]);
  });
});

type Author = "another member" | "a client" | "a visitor" | "the caller";
const DELETE = "SELECT app.comment_delete($1, $2, $3, $4)";
const EDIT = "SELECT app.comment_edit($1, $2, $3)";
const remove = (ctx: TenantCtx, ws: string, comment: string) =>
  t.exec(ctx, DELETE, [ws, comment, requestId(), IP]);
const rewrite = (ctx: TenantCtx, ws: string, comment: string) =>
  t.exec(ctx, EDIT, [ws, comment, "rewritten"]);

// A visitor's comment carries a typed name, so a delete has a name to blank.
async function writtenBy(h: Home, author: Author, o: Plant = {}): Promise<string> {
  if (author === "the caller") return plantComment(h, o);
  if (author === "another member") return plantComment(h, { ...o, author: U.admin });
  const kind = author === "a client" ? "portal" : "share";
  return t.admin(async (client) => {
    const made = await client.query(
      `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id,
         body, author_name)
       VALUES ($1, $2, $3, 'client', $4, $5, 'a comment', $6) RETURNING id`,
      [h.ws, h.post, h.version, kind, randomUUID(), kind === "share" ? "A Visitor" : null],
    );
    return made.rows[0].id as string;
  });
}
const factsOf = async (id: string) => {
  const row = await commentRow(id);
  return [row?.body, row?.author_name ?? null, row?.deleted_at != null];
};
const auditsOf = (id: string) =>
  t.rows("SELECT 1 FROM app.audit_logs WHERE resource_id = $1 AND action LIKE 'comment.%'", [id]);

const WRITES = [
  ["edits", rewrite],
  ["deletes", remove],
] as const;
const FOREIGN: [Author, "editor" | "admin"][] = [
  ["another member", "editor"],
  ["a client", "editor"],
  ["a client", "admin"],
  ["a visitor", "editor"],
];

describe("editing and deleting another's comment", () => {
  it.each(
    FOREIGN.flatMap(([author, seatName]) =>
      WRITES.map(([verb, write]) => [seatName, verb, author, write] as const),
    ),
  )("an %s never %s what %s wrote", async (seatName, _verb, author, write) => {
    const h = await home();
    const comment = await writtenBy(h, author);
    const before = await commentRow(comment);
    const answer = await write(seat(U[seatName], h.ws), h.ws, comment);
    expect(answer.error?.code).toMatch(/^(42501|SH403)$/);
    expect(await commentRow(comment)).toEqual(before);
  });
});

describe("editing and deleting a comment", () => {
  it("the author rewrites their own, which is marked edited", async () => {
    const h = await home();
    const comment = await writtenBy(h, "the caller");
    expect((await rewrite(seat(U.editor, h.ws), h.ws, comment)).error?.message).toBeUndefined();
    const row = await commentRow(comment);
    expect([row?.body, row?.edited_at != null]).toEqual(["rewritten", true]);
  });

  it("saving the same words leaves the comment unmarked", async () => {
    const h = await home();
    const comment = await writtenBy(h, "the caller");
    const same = String((await commentRow(comment))?.body);
    const answer = await t.exec(seat(U.editor, h.ws), EDIT, [h.ws, comment, same]);
    expect(answer.error?.message).toBeUndefined();
    expect((await commentRow(comment))?.edited_at ?? null).toBeNull();
  });

  it.each<[string, "editor" | "admin", Author]>([
    ["the author deletes their own", "editor", "the caller"],
    ["whoever manages share links deletes a visitor's, name blanked too", "admin", "a visitor"],
  ])("%s: the row stays, blank, and the delete is in the audit log", async (_title, seatName, author) => {
    const h = await home();
    const comment = await writtenBy(h, author);
    const answer = await remove(seat(U[seatName], h.ws), h.ws, comment);
    expect(answer.error?.message).toBeUndefined();
    expect(await factsOf(comment)).toEqual(["", null, true]);
    expect(await auditsOf(comment)).toHaveLength(1);
  });

  it("an applied suggestion is deleted with its replacement text", async () => {
    const h = await home();
    const comment = await suggestionOn(h);
    await t.rows("UPDATE app.content_comments SET applied_version_id = version_id WHERE id = $1", [comment]);
    const answer = await remove(seat(U.editor, h.ws), h.ws, comment);
    expect(answer.error?.message).toBeUndefined();
    const row = await commentRow(comment);
    expect([row?.body, row?.suggestion]).toEqual(["", null]);
  });
});

describe("an organization admin with no member row", () => {
  it("may withdraw an approval request, as an Owner or Admin member may", async () => {
    const { ws, request } = await t.admin(async (client) => {
      const w = await freshWorkspace(client);
      const { policy, plan } = await plantPolicy(client, w);
      const planted = await plantPost(client, w);
      return { ws: w, request: await plantRequest(client, w, { planted, policy, plan, state: "open" }) };
    });
    const withdraw = "SELECT app.withdraw_approval_request($1, $2, $3, $4)";
    const answer = await t.exec(seat(U.orgAdmin, ws), withdraw, [ws, request, requestId(), IP]);
    expect(answer.error).toBeUndefined();
    const [stored] = await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [request]);
    expect(stored?.state).toBe("withdrawn");
  });
});
