import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// The saved-text tables (snippets, hashtag groups, templates, ideas with their post links) and the mention cache are
// written only through definers: who may call each, that no runtime role can write a table, that a cache row never
// crosses a workspace, what the cache write bounds, and that a concurrent save or delete ends in one clear answer.
const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const seat = (user: string, workspace: string): TenantCtx => ({
  ...asUser(user),
  organizationId: OA,
  workspaceIds: [workspace],
  writeWorkspaceId: workspace,
});
const EDITOR = seat(U.editor, WA);
const VIEWER = seat(U.viewer, WA);
const OUTSIDER = seat(U.bOwner, WB);
const THEIRS = OUTSIDER;
const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };
const JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" };

interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[] = [], pool = "app"): Promise<Answer> {
  const client = await openTx(db.pool(pool as "app"), ctx);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return { rows: answer, error: undefined };
  } catch (error) {
    return { rows: [], error: error as Answer["error"] };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const TABLES = ["snippets", "hashtag_groups", "templates", "ideas", "idea_posts", "mention_cache"];
const SNIPPET_SAVE = "SELECT * FROM app.snippet_save($1, $2, $3, $4, $5, $6)";
const SNIPPET_DELETE = "SELECT app.snippet_delete($1, $2)";
const GROUP_SAVE = "SELECT * FROM app.hashtag_group_save($1, $2, $3, $4::text[], $5)";
const GROUP_DELETE = "SELECT app.hashtag_group_delete($1, $2)";
const TEMPLATE_SAVE = "SELECT * FROM app.template_save($1, $2, $3, $4::jsonb, $5)";
const TEMPLATE_DELETE = "SELECT app.template_delete($1, $2)";
const IDEA_SAVE = "SELECT * FROM app.idea_save($1, $2, $3, $4, $5)";
const IDEA_DELETE = "SELECT app.idea_delete($1, $2)";
const IDEA_LINK = "SELECT app.idea_link($1, $2, $3)";
const CACHE_PUT = "SELECT app.mention_cache_put($1, $2, $3::jsonb)";

const entry = (id: string, handle = `handle-${id}`) => ({
  provider_user_id: id,
  handle,
  display_name: `Name ${id}`,
});
const entries = (count: number) =>
  JSON.stringify(Array.from({ length: count }, (_, at) => entry(`user-${at}`)));

let channelA = "";
let channelB = "";
const SHARED_ACCOUNT = "shared-provider-account-1";
async function plantChannel(workspace: string, account: string): Promise<string> {
  const [channel] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1, 'composer-floor', 'profile', $2, $2, 'connected') RETURNING id`,
    [workspace, account],
  );
  return channel?.id as string;
}
async function plantPost(workspace = WA): Promise<string> {
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
     VALUES ($1, 'user', $2, 'draft') RETURNING id`,
    [workspace, U.editor],
  );
  return post?.id as string;
}
const count = async (table: string) =>
  (await rows(`SELECT count(*)::int AS n FROM app.${table}`))[0]?.n as number;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  channelA = await plantChannel(WA, SHARED_ACCOUNT);
  channelB = await plantChannel(WB, SHARED_ACCOUNT);
});
afterAll(() => db.drop());
afterEach(async () => {
  for (const table of TABLES.filter((name) => name !== "idea_posts")) {
    await rows(`DELETE FROM app.${table}`).catch(() => undefined);
  }
});

describe("the tables of the composer helpers", () => {
  it("every table exists with row security enabled and forced", async () => {
    const found = await rows(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class AS c
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'app' AND c.relname = ANY ($1::text[]) ORDER BY c.relname`,
      [TABLES],
    );
    expect(found).toEqual(
      [...TABLES].sort().map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })),
    );
  });

  it("no runtime role holds a write privilege on any of them", async () => {
    const granted = await rows(
      `SELECT r.rolname, t.name, p.privilege
       FROM unnest($1::text[]) AS t (name)
       CROSS JOIN (VALUES ('shoutory_app'), ('shoutory_worker')) AS r (rolname)
       CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p (privilege)
       WHERE to_regclass('app.' || t.name) IS NOT NULL
         AND has_table_privilege(r.rolname, 'app.' || t.name, p.privilege)`,
      [TABLES],
    );
    const existing = await rows(
      "SELECT count(*)::int AS n FROM unnest($1::text[]) AS t (name) WHERE to_regclass('app.' || t.name) IS NOT NULL",
      [TABLES],
    );
    expect({ tables: existing[0]?.n, granted }).toEqual({ tables: TABLES.length, granted: [] });
  });
});

describe("who may call the write definers", () => {
  const id = () => randomUUID();
  const CALLS: [string, () => [string, unknown[]]][] = [
    ["snippet_save", () => [SNIPPET_SAVE, [WA, null, "snippet", "Sign-off", "Thanks for reading", null]]],
    ["snippet_delete", () => [SNIPPET_DELETE, [WA, id()]]],
    ["hashtag_group_save", () => [GROUP_SAVE, [WA, null, "Launch", ["launch", "news"], null]]],
    ["hashtag_group_delete", () => [GROUP_DELETE, [WA, id()]]],
    ["template_save", () => [TEMPLATE_SAVE, [WA, null, "Weekly", JSON.stringify({ variants: [] }), null]]],
    ["template_delete", () => [TEMPLATE_DELETE, [WA, id()]]],
    ["idea_save", () => [IDEA_SAVE, [WA, null, "An idea", "Its body", null]]],
    ["idea_delete", () => [IDEA_DELETE, [WA, id()]]],
    ["idea_link", () => [IDEA_LINK, [WA, id(), id()]]],
    ["mention_cache_put", () => [CACHE_PUT, [WA, channelA, entries(1)]]],
  ];
  const REFUSED: [string, TenantCtx, string][] = [
    ["a viewer", VIEWER, "app"],
    ["an editor of another workspace", OUTSIDER, "app"],
    ["a portal contact", PORTAL, "app"],
    ["the worker role", JOB, "worker"],
  ];
  it.each(
    CALLS.flatMap(([name, build]) =>
      REFUSED.map(([who, ctx, pool]) => [name, who, ctx, pool, build] as const),
    ),
  )("%s refuses %s and changes nothing", async (_name, _who, ctx, pool, build) => {
    const [sql, params] = build();
    expect((await exec(ctx, sql, params, pool)).error?.code).toBe("42501");
    const left = await Promise.all(TABLES.map((table) => count(table)));
    expect(left).toEqual(TABLES.map(() => 0));
  });

  it("an editor is allowed each save, and the row answers its version", async () => {
    const saved = await exec(EDITOR, SNIPPET_SAVE, [WA, null, "snippet", "Sign-off", "Thanks", null]);
    expect([saved.error, saved.rows[0]?.version]).toEqual([undefined, 1]);
    expect(await count("snippets")).toBe(1);
  });
});

describe("the mention cache", () => {
  it("the same provider account in two workspaces keeps two separate sets of rows that never cross", async () => {
    const mine = await exec(EDITOR, CACHE_PUT, [WA, channelA, JSON.stringify([entry("same-user", "ahmed")])]);
    const theirs = await exec(THEIRS, CACHE_PUT, [
      WB,
      channelB,
      JSON.stringify([entry("same-user", "ahmed")]),
    ]);
    expect([mine.error, theirs.error]).toEqual([undefined, undefined]);
    expect(await count("mention_cache")).toBe(2);
    const seenByA = await exec(EDITOR, "SELECT workspace_id FROM app.mention_cache");
    const seenByB = await exec(THEIRS, "SELECT workspace_id FROM app.mention_cache");
    expect([seenByA.rows, seenByB.rows]).toEqual([[{ workspace_id: WA }], [{ workspace_id: WB }]]);
  });

  it("a channel of another workspace is refused and caches nothing", async () => {
    const answer = await exec(EDITOR, CACHE_PUT, [WA, channelB, entries(1)]);
    expect(answer.error?.code).toBe("42501");
    expect(await count("mention_cache")).toBe(0);
  });

  it("more than 10 rows in one call is refused and caches nothing", async () => {
    const answer = await exec(EDITOR, CACHE_PUT, [WA, channelA, entries(11)]);
    expect(answer.error?.code).toBe("22023");
    expect(await count("mention_cache")).toBe(0);
  });

  it("a hostile handle is refused by the table's own check, and the same user twice stores one row", async () => {
    const hostile = ["x}} {{y", "@everyone", "a b", `${"a".repeat(65)}`];
    for (const handle of hostile) {
      const answer = await exec(EDITOR, CACHE_PUT, [WA, channelA, JSON.stringify([entry("u-1", handle)])]);
      expect(answer.error?.code, handle).toBe("22023");
    }
    const twice = await exec(EDITOR, CACHE_PUT, [
      WA,
      channelA,
      JSON.stringify([entry("u-2", "first"), entry("u-2", "second")]),
    ]);
    expect(twice.error).toBeUndefined();
    expect(await rows("SELECT provider_user_id FROM app.mention_cache")).toEqual([
      { provider_user_id: "u-2" },
    ]);
  });
});

describe("concurrent writes", () => {
  it("two saves of one snippet name at once end with one row and one conflict", async () => {
    const save = () => exec(EDITOR, SNIPPET_SAVE, [WA, null, "snippet", "Same name", "Body", null]);
    const [first, second] = await Promise.all([save(), save()]);
    expect([first.error?.code, second.error?.code].sort()).toEqual(["SH409", undefined].sort());
    expect(await count("snippets")).toBe(1);
  });

  it("an idea deleted while a conversion links it refuses the link as not found", async () => {
    const saved = await exec(EDITOR, IDEA_SAVE, [WA, null, "Idea to convert", "Body", null]);
    expect(saved.error).toBeUndefined();
    const idea = saved.rows[0]?.idea_id as string;
    const post = await plantPost();
    const first = await openTx(db.pool("app"), EDITOR);
    const second = await openTx(db.pool("app"), EDITOR);
    const outcome = await holdThenRace(
      rows,
      first,
      second,
      (client, n) => client.query(n === 1 ? IDEA_DELETE : IDEA_LINK, n === 1 ? [WA, idea] : [WA, idea, post]),
      3_000,
    );
    expect((outcome.secondError as { code?: string } | undefined)?.code).toBe("42501");
    expect(await count("idea_posts")).toBe(0);
  });
});
