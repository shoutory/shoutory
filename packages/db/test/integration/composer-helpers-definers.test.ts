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
import { openTx } from "../support/race.js";

// What the saved-text definers do for a member who may call them: the caps, the names, the version a save names, the
// ids a template may carry, what a delete leaves, and the channel a cache row needs.
const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
const EDITOR: TenantCtx = {
  ...asUser(U.editor),
  organizationId: OA,
  workspaceIds: [WA],
  writeWorkspaceId: WA,
};

interface Answer {
  rows: Record<string, unknown>[];
  code: string | undefined;
}
async function exec(sql: string, params: unknown[] = []): Promise<Answer> {
  const client = await openTx(db.pool("app"), EDITOR);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return { rows: answer, code: undefined };
  } catch (error) {
    return { rows: [], code: (error as { code?: string }).code };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const SNIPPET = "SELECT * FROM app.snippet_save($1, $2, $3, $4, $5, $6)";
const GROUP = "SELECT * FROM app.hashtag_group_save($1, $2, $3, $4::text[], $5)";
const TEMPLATE = "SELECT * FROM app.template_save($1, $2, $3, $4::jsonb, $5)";
const IDEA = "SELECT * FROM app.idea_save($1, $2, $3, $4, $5)";

let channelA = "";
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  const [planted] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1, 'composer-defs', 'profile', 'defs-1', 'defs-1', 'connected') RETURNING id`,
    [WA],
  );
  channelA = String(planted?.id);
});
afterAll(() => db.drop());
afterEach(async () => {
  for (const table of ["idea_posts", "mention_cache", "snippets", "hashtag_groups", "templates", "ideas"]) {
    await rows(`DELETE FROM app.${table}`);
  }
  await rows("UPDATE app.channels SET connection_state = 'connected' WHERE id = $1", [channelA]);
});

const count = async (table: string) =>
  (await rows(`SELECT count(*)::int AS n FROM app.${table}`))[0]?.n as number;

describe("the caps of a workspace", () => {
  // [table, the cap, rows to plant in one statement, the save that would be one over]
  const CAPS: [string, number, string, string, unknown[]][] = [
    [
      "snippets",
      200,
      "INSERT INTO app.snippets (workspace_id, kind, name, body, created_by) SELECT $1, 'snippet', 'n' || g, 'b', $2 FROM generate_series(1, 200) g",
      SNIPPET,
      [WA, null, "snippet", "One more", "Body", null],
    ],
    [
      "hashtag_groups",
      100,
      "INSERT INTO app.hashtag_groups (workspace_id, name, tags, created_by) SELECT $1, 'n' || g, ARRAY['a'], $2 FROM generate_series(1, 100) g",
      GROUP,
      [WA, null, "One more", ["a"], null],
    ],
    [
      "templates",
      100,
      `INSERT INTO app.templates (workspace_id, name, snapshot, created_by) SELECT $1, 'n' || g, '{"variants": []}'::jsonb, $2 FROM generate_series(1, 100) g`,
      TEMPLATE,
      [WA, null, "One more", JSON.stringify({ variants: [] }), null],
    ],
    [
      "ideas",
      1000,
      "INSERT INTO app.ideas (workspace_id, title, created_by) SELECT $1, 'n' || g, $2 FROM generate_series(1, 1000) g",
      IDEA,
      [WA, null, "One more", "", null],
    ],
  ];
  it.each(CAPS)(
    "%s: the next one over %i is refused 53400 and writes nothing",
    async (table, cap, plant, save, args) => {
      await rows(plant, [WA, U.editor]);
      expect(await count(table)).toBe(cap);
      expect((await exec(save, args)).code).toBe("53400");
      expect(await count(table)).toBe(cap);
    },
  );
});

describe("names and versions", () => {
  // [save, a first call, a second call that names the same thing in another case]
  const NAMES: [string, string, unknown[], unknown[]][] = [
    [
      "a snippet",
      SNIPPET,
      [WA, null, "snippet", "Sign-off", "A", null],
      [WA, null, "snippet", "SIGN-OFF", "B", null],
    ],
    ["a hashtag group", GROUP, [WA, null, "Launch", ["a"], null], [WA, null, "LAUNCH", ["b"], null]],
    [
      "a template",
      TEMPLATE,
      [WA, null, "Weekly", '{"variants": []}', null],
      [WA, null, "WEEKLY", '{"variants": []}', null],
    ],
  ];
  it.each(NAMES)("%s named twice, whatever the case, is refused SH409", async (_what, save, first, again) => {
    expect((await exec(save, first)).code).toBeUndefined();
    expect((await exec(save, again)).code).toBe("SH409");
  });

  it("a snippet and a variable of one name are two rows", async () => {
    expect((await exec(SNIPPET, [WA, null, "snippet", "price", "A", null])).code).toBeUndefined();
    expect((await exec(SNIPPET, [WA, null, "variable", "price", "9", null])).code).toBeUndefined();
  });

  // [what, the arguments]
  const OUT_OF_BOUNDS: [string, unknown[]][] = [
    ["a variable name with a capital", [WA, null, "variable", "Price", "9", null]],
    ["a variable name over 32 characters", [WA, null, "variable", `a${"b".repeat(32)}`, "9", null]],
    ["a variable value over 500 characters", [WA, null, "variable", "price", "x".repeat(501), null]],
    ["a snippet body over 2000 characters", [WA, null, "snippet", "Long", "x".repeat(2001), null]],
    ["an unknown kind", [WA, null, "macro", "Long", "x", null]],
  ];
  it.each(OUT_OF_BOUNDS)("%s is refused 22023", async (_what, args) => {
    expect((await exec(SNIPPET, args)).code).toBe("22023");
  });

  it("a save names the version it was read at: the right one moves it on, a stale one is SH409", async () => {
    const made = await exec(SNIPPET, [WA, null, "snippet", "Versioned", "A", null]);
    const id = made.rows[0]?.snippet_id;
    const moved = await exec(SNIPPET, [WA, id, "snippet", "Versioned", "B", 1]);
    expect(moved.rows[0]?.version).toBe(2);
    expect((await exec(SNIPPET, [WA, id, "snippet", "Versioned", "C", 1])).code).toBe("SH409");
    expect((await rows("SELECT body FROM app.snippets WHERE id = $1", [id]))[0]?.body).toBe("B");
  });

  it("a save of an id that is not there is refused as the caller's own refusal, never SH409", async () => {
    expect((await exec(SNIPPET, [WA, randomUUID(), "snippet", "Ghost", "A", 1])).code).toBe("42501");
  });
});

describe("the ids a template may carry", () => {
  const snapshot = (variants: object[], labels: string[] = []) =>
    JSON.stringify({ variants, label_ids: labels });
  const variant = (channel: string, media: object[] = []) => ({
    channel_id: channel,
    locale: null,
    post_type: "text",
    text: "Hi",
    parts: [],
    settings: {},
    media,
  });
  let foreignChannel = "";
  let foreignLabel = "";
  beforeAll(async () => {
    foreignChannel = (
      await rows(
        `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
         VALUES ($1, 'composer-defs', 'profile', 'defs-b', 'defs-b', 'connected') RETURNING id`,
        [WB],
      )
    )[0]?.id as string;
    foreignLabel = (
      await rows(
        "INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, 'theirs', 'blue') RETURNING id",
        [WB],
      )
    )[0]?.id as string;
  });

  const REFUSED: [string, () => string, string][] = [
    ["a channel of another workspace", () => snapshot([variant(foreignChannel)]), "42501"],
    ["a channel that does not exist", () => snapshot([variant(randomUUID())]), "42501"],
    ["a label of another workspace", () => snapshot([variant(channelA)], [foreignLabel]), "42501"],
    ["media in a variant", () => snapshot([variant(channelA, [{ media_id: randomUUID() }])]), "22023"],
    ["a snapshot with no variants list", () => JSON.stringify({ label_ids: [] }), "22023"],
  ];
  it.each(REFUSED)("%s is refused %#", async (_what, build, code) => {
    expect((await exec(TEMPLATE, [WA, null, "Bad", build(), null])).code).toBe(code);
    expect(await count("templates")).toBe(0);
  });

  it("the channels and labels of the workspace itself are accepted", async () => {
    expect(
      (await exec(TEMPLATE, [WA, null, "Good", snapshot([variant(channelA)]), null])).code,
    ).toBeUndefined();
  });
});

describe("what a delete leaves", () => {
  it("an idea deleted takes its links and leaves the drafts made from it", async () => {
    const [post] = await rows(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
      [WA, U.editor],
    );
    const idea = (await exec(IDEA, [WA, null, "Convert me", "", null])).rows[0]?.idea_id;
    expect((await exec("SELECT app.idea_link($1, $2, $3)", [WA, idea, post?.id])).code).toBeUndefined();
    expect((await rows("SELECT status FROM app.ideas WHERE id = $1", [idea]))[0]?.status).toBe("converted");
    expect((await exec("SELECT app.idea_delete($1, $2)", [WA, idea])).code).toBeUndefined();
    expect(await count("idea_posts")).toBe(0);
    expect(await rows("SELECT id FROM app.posts WHERE id = $1", [post?.id])).toHaveLength(1);
  });

  it("linking an idea to a post of another workspace or one that is gone is refused", async () => {
    const idea = (await exec(IDEA, [WA, null, "Link me", "", null])).rows[0]?.idea_id;
    expect((await exec("SELECT app.idea_link($1, $2, $3)", [WA, idea, randomUUID()])).code).toBe("42501");
    expect(await count("idea_posts")).toBe(0);
  });
});

describe("the mention cache write", () => {
  const put = (channel: string, entries: object[]) =>
    exec("SELECT app.mention_cache_put($1, $2, $3::jsonb)", [WA, channel, JSON.stringify(entries)]);
  const entry = { provider_user_id: "u-1", handle: "alice", display_name: "Alice" };

  it("is refused SH409 for a channel that is not connected, and writes nothing", async () => {
    await rows("UPDATE app.channels SET connection_state = 'disabled' WHERE id = $1", [channelA]);
    expect((await put(channelA, [entry])).code).toBe("SH409");
    expect(await count("mention_cache")).toBe(0);
  });

  it("writes in the order of the provider user id, answers how many, and keeps one row for a user fetched again", async () => {
    const first = await put(channelA, [
      { ...entry, provider_user_id: "u-2", handle: "bob" },
      { ...entry, provider_user_id: "u-1" },
    ]);
    expect(first.rows[0]?.mention_cache_put).toBe(2);
    await put(channelA, [{ ...entry, display_name: "Alice Renamed" }]);
    expect(
      await rows("SELECT provider_user_id, display_name FROM app.mention_cache ORDER BY provider_user_id"),
    ).toEqual([
      { provider_user_id: "u-1", display_name: "Alice Renamed" },
      { provider_user_id: "u-2", display_name: "Alice" },
    ]);
  });

  it("purges a row not fetched for 30 days and keeps one fetched inside them", async () => {
    await put(channelA, [entry, { ...entry, provider_user_id: "u-2", handle: "bob" }]);
    await rows(
      "UPDATE app.mention_cache SET fetched_at = now() - CASE provider_user_id WHEN 'u-1' THEN interval '31 days' ELSE interval '29 days' END",
    );
    const client = await openTx(db.pool("worker"), {
      principalKind: "job",
      principalId: randomUUID(),
      jobPurpose: "maintenance",
    });
    try {
      await client.query("SELECT app.purge_expired('app.mention_cache')");
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(
      (await rows("SELECT provider_user_id FROM app.mention_cache")).map((row) => row.provider_user_id),
    ).toEqual(["u-2"]);
  });
});
