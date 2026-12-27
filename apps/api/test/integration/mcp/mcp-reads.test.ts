import type { Scope } from "@shoutory/core/authz/scopes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Called,
  call,
  keyFor,
  type McpWorld,
  startMcpWorld,
  tokenFor,
  UNKNOWN_ID,
  whileLocked,
} from "../../support/mcp-world.js";
import { API, issue, seedClient } from "../../support/oauth-world.js";
import { bearer, dataOf, idem, postsPath, send, variantOf } from "../../support/public-posts-world.js";
import { addWorkspaceMember, seedChannel, seedWorkspace, signedUser } from "../../support/tenancy.js";

let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 120_000);
afterAll(() => w.fx.close());

async function post(workspace: string, channel: string, text: string, who = w.owner): Promise<string> {
  const made = await send(w, "POST", postsPath(workspace), {
    headers: { cookie: who.cookie, ...idem() },
    body: { draft: { variants: [variantOf(channel, text)] } },
  });
  return (await dataOf(made)).id as string;
}

describe("search and fetch read only the grant's workspaces", () => {
  it("matches post text case-insensitively with % and _ as literal characters", async () => {
    const hit = await post(w.ws, w.channel, "Ratio is 100%_done today");
    await post(w.ws, w.channel, "Ratio is 100xxdone today");
    const reader = await keyFor(w, ["posts:read"]);
    const [literal, folded] = await Promise.all([
      call(w, reader.key, "search", { query: "100%_done" }),
      call(w, reader.key, "search", { query: "RATIO IS 100%" }),
    ]);
    expect(literal.data?.results?.map((r) => r.id)).toEqual([hit]);
    expect(folded.data?.results?.map((r) => r.id)).toEqual([hit]);
  });

  it("returns at most 20 results, newest first, in the shape {id, title, url}", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 22; n++) ids.push(await post(w.ws, w.channel, `zebra ${"long ".repeat(30)}${n}`));
    const reader = await keyFor(w, ["posts:read"]);
    const answer = await call(w, reader.key, "search", { query: "zebra" });
    const results = answer.data?.results ?? [];
    expect(results.map((r) => r.id)).toEqual(ids.slice(-20).reverse());
    expect(Object.keys(results[0] ?? {}).sort()).toEqual(["id", "title", "url"]);
    expect(results[0]?.title?.length).toBeLessThanOrEqual(80);
    expect(results[0]?.url).toContain(results[0]?.id);
    expect(JSON.parse(answer.text ?? "null")).toEqual(answer.data);
  });

  it("refuses a query under 2 or over 200 characters after trimming", async () => {
    const reader = await keyFor(w, ["posts:read"]);
    const answers = await Promise.all(
      [" a ", "x".repeat(201)].map((query) => call(w, reader.key, "search", { query })),
    );
    expect(answers.map((a) => a.error?.code)).toEqual(["validation_failed", "validation_failed"]);
  });

  it("covers the workspaces of the grant and no others", async () => {
    const mine = await post(w.ws, w.channel, "kestrel in A");
    const second = await post(w.wsB, w.channelB, "kestrel in B");
    const foreign = await post(w.other, w.otherChannel, "kestrel abroad", w.foreign);
    const both = await keyFor(w, ["posts:read"], { workspaces: [w.ws, w.wsB] });
    const onlyA = await keyFor(w, ["posts:read"], { workspaces: [w.ws] });
    const ids = async (key: string) =>
      ((await call(w, key, "search", { query: "kestrel" })).data?.results ?? []).map((r) => r.id).sort();
    expect(await ids(both.key)).toEqual([mine, second].sort());
    expect(await ids(onlyA.key)).toEqual([mine]);
    expect(await ids(onlyA.key)).not.toContain(foreign);
  });
});

describe("the excerpt of a long post", () => {
  it("is cut between characters, never inside one", async () => {
    const id = await post(w.ws, w.channel, `${"x".repeat(139)}😀 tail`);
    const reader = await keyFor(w, ["posts:read"]);
    const answer = await call(w, reader.key, "list_posts", { workspace_id: w.ws });
    const listed = (parsed(answer).posts as { id: string; excerpt: string }[]).find((p) => p.id === id);
    expect(listed?.excerpt).toBe(`${"x".repeat(139)}😀`);
  });
});

describe("the title of a post edited after it was scheduled", () => {
  it("is the text that goes out, in fetch", async () => {
    const id = await post(w.ws, w.channel, "the frozen words");
    await w.fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const later = await client.query(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         SELECT v.workspace_id, v.post_id, v.version_no + 1, v.kind,
           jsonb_set(v.snapshot, '{draft,variants,0,text}', '"the words since"'), v.snapshot_hash, v.created_by
         FROM app.post_versions AS v JOIN app.posts AS p ON p.current_version_id = v.id WHERE p.id = $1
         RETURNING id`,
        [id],
      );
      await client.query(
        `UPDATE app.post_variants AS s SET schedule_state = 'scheduled', frozen_version_id = p.current_version_id,
           text = 'the words since' FROM app.posts AS p WHERE p.id = s.post_id AND s.post_id = $1`,
        [id],
      );
      await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [
        id,
        later.rows[0].id,
      ]);
      await client.query("COMMIT");
    });
    const reader = await keyFor(w, ["posts:read"]);
    const answer = await call(w, reader.key, "fetch", { id });
    expect(answer.data?.title).toBe("the frozen words");
  });
});

describe("search over many workspaces", () => {
  it("looks in at most 20 workspaces of the grant, the first twenty by id", async () => {
    const spare: string[] = [];
    for (let n = 0; n < 19; n++) {
      const made = await seedWorkspace(w.fx, w.org);
      await addWorkspaceMember(w.fx, made, w.owner.id, "owner");
      spare.push(made);
    }
    const last = spare[spare.length - 1] as string;
    const channel = await seedChannel(w.fx, last, "connected", "mcp-last", "fixture_oauth");
    await post(last, channel, "heron only in the twenty-first workspace");
    await post(w.ws, w.channel, "heron in the first workspace");
    const key = await keyFor(w, ["posts:read"], { workspaces: [w.ws, w.wsB, ...spare] });
    const answer = await call(w, key.key, "search", { query: "heron" });
    expect((answer.data?.results ?? []).map((r) => r.title)).toEqual(["heron in the first workspace"]);
  });
});

describe("fetch and the scope of both", () => {
  it("answers fetch with {id, title, text, url, metadata}, and a foreign or unknown id with the same not-found", async () => {
    const mine = await post(w.ws, w.channel, "fetch me");
    const second = await post(w.wsB, w.channelB, "fetch not me");
    const onlyA = await keyFor(w, ["posts:read"], { workspaces: [w.ws] });
    const [found, foreign, unknown] = (await Promise.all(
      [mine, second, UNKNOWN_ID].map((id) => call(w, onlyA.key, "fetch", { id })),
    )) as [Called, Called, Called];
    expect(Object.keys(found.data ?? {}).sort()).toEqual(["id", "metadata", "text", "title", "url"]);
    expect(Object.keys(found.data?.metadata ?? {})).toEqual(expect.arrayContaining(["status", "channels"]));
    expect(foreign.error).toEqual(unknown.error);
    expect(unknown.error?.code).toBe("not_found");
  });

  it("skips a workspace whose role its key's creator has lost, and finds the post in the next", async () => {
    await addWorkspaceMember(w.fx, w.wsB, w.admin.id, "admin");
    const second = await post(w.wsB, w.channelB, "fetch after a lost role");
    const key = await keyFor(w, ["posts:read"], { creator: w.admin, workspaces: [w.ws, w.wsB] });
    await w.fx.admin((c) =>
      c.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
        w.ws,
        w.admin.id,
      ]),
    );
    const answer = await call(w, key.key, "fetch", { id: second });
    expect([answer.isError, answer.data?.title]).toEqual([false, "fetch after a lost role"]);
  });

  it("refuses a token without posts:read", async () => {
    const key = await keyFor(w, ["channels:read"]);
    const answers = await Promise.all([
      call(w, key.key, "search", { query: "kestrel" }),
      call(w, key.key, "fetch", { id: UNKNOWN_ID }),
    ]);
    expect(answers.map((a) => a.status)).toEqual([403, 403]);
  });
});

// A tool result may be 40,000 characters; a longer answer is cut and says how to get the rest.
const LIMIT = 40_000;
const fits = (answer: Called) => [answer.isError, (answer.text?.length ?? 0) <= LIMIT];
const parsed = (answer: Called) => JSON.parse(answer.text ?? "{}") as Record<string, unknown>;

describe("a workspace with more channels than one answer holds", () => {
  const CROWD = 150;
  let crowded: string;
  let ids: string[];
  let key: string;
  beforeAll(async () => {
    crowded = await seedWorkspace(w.fx, w.org);
    await addWorkspaceMember(w.fx, crowded, w.owner.id, "owner");
    const made = await w.fx.admin((c) =>
      c.query(
        `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
           connection_state)
         SELECT $1, 'fixture_oauth', 'profile', 'crowd-' || n, 'crowd-' || n || '-' || repeat('n', 240),
           'needs_reconnect'
         FROM generate_series(1, $2::int) AS n RETURNING id`,
        [crowded, CROWD],
      ),
    );
    ids = made.rows.map((row) => row.id as string);
    key = (await keyFor(w, ["posts:read", "channels:read"], { workspaces: [crowded] })).key;
  });

  it("trims the workspace context and names the lists it trimmed", async () => {
    const answer = await call(w, key, "get_workspace_context", { workspace_id: crowded });
    expect(fits(answer)).toEqual([false, true]);
    expect(parsed(answer).truncated).toContain("channels");
  });

  it("pages the channels and reaches every one of them", async () => {
    const seen: string[] = [];
    let cursor: unknown;
    for (let page = 0; page < 10; page++) {
      const answer = await call(w, key, "list_channels", {
        workspace_id: crowded,
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(fits(answer)).toEqual([false, true]);
      const body = parsed(answer) as { channels: { id: string }[]; next_cursor?: string };
      seen.push(...body.channels.map((channel) => channel.id));
      cursor = body.next_cursor;
      if (cursor === undefined) break;
    }
    expect(seen.sort()).toEqual(ids.sort());
  });
});

describe("a full page of channels", () => {
  // The longest name a channel may have, in characters that count twice in an answer's length, on broken channels,
  // whose entries carry the most fields.
  it("fits one answer with the longest names, and no page is cut", async () => {
    const workspace = await seedWorkspace(w.fx, w.org);
    await addWorkspaceMember(w.fx, workspace, w.owner.id, "owner");
    await w.fx.admin((c) =>
      c.query(
        `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
           connection_state, state_reason)
         SELECT $1, 'fixture_oauth', 'profile', 'long-' || n, repeat('😀', 256), 'needs_reconnect', 'revoked_confirmed'
         FROM generate_series(1, 60) AS n`,
        [workspace],
      ),
    );
    const key = await keyFor(w, ["channels:read"], { workspaces: [workspace] });
    const answer = await call(w, key.key, "list_channels", { workspace_id: workspace });
    expect(fits(answer)).toEqual([false, true]);
    const body = parsed(answer) as { channels: unknown[]; next_cursor?: string };
    expect([body.channels.length, typeof body.next_cursor]).toEqual([50, "string"]);
  });

  it("asks for the next page, not for a network, when every channel of a page was removed", async () => {
    const workspace = await seedWorkspace(w.fx, w.org);
    await addWorkspaceMember(w.fx, workspace, w.owner.id, "owner");
    await w.fx.admin((c) =>
      c.query(
        `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
           connection_state)
         SELECT $1, 'fixture_oauth', 'profile', 'gone-' || n, 'gone',
           CASE WHEN n <= 50 THEN 'disconnected' ELSE 'connected' END
         FROM generate_series(1, 51) AS n ORDER BY n`,
        [workspace],
      ),
    );
    const key = await keyFor(w, ["channels:read"], { workspaces: [workspace] });
    const answer = await call(w, key.key, "list_channels", { workspace_id: workspace });
    const body = parsed(answer) as { count: number; next_cursor?: string; next_step: string };
    expect([body.count, typeof body.next_cursor]).toEqual([0, "string"]);
    expect(body.next_step).toBe("This page shows no channel. Call again with next_cursor.");
  });
});

// The ids of every page of a list tool; each page must fit one answer.
async function walked(key: string, tool: string, args: Record<string, unknown>, field: "items" | "posts") {
  const seen: string[] = [];
  let cursor: unknown;
  for (let page = 0; page < 30; page++) {
    const answer = await call(w, key, tool, { ...args, ...(cursor === undefined ? {} : { cursor }) });
    expect(fits(answer)).toEqual([false, true]);
    const body = parsed(answer) as { next_cursor?: string } & Record<string, { id: string }[]>;
    seen.push(...(body[field] ?? []).map((row) => row.id));
    cursor = body.next_cursor;
    if (cursor === undefined) break;
  }
  return seen;
}

describe("a page whose rows are too long for one answer", () => {
  let workspace: string;
  beforeAll(async () => {
    workspace = await seedWorkspace(w.fx, w.org);
    await addWorkspaceMember(w.fx, workspace, w.owner.id, "owner");
  });

  it("gives find_media fewer items and a cursor to the rest", async () => {
    const made = await w.fx.admin((c) =>
      c.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, tags)
         SELECT uuidv7(), $1::uuid, 'ws/' || $1::uuid::text || '/k/' || n || '/original', n || repeat('f', 240), 'image/png',
                'upload', $2, 'pending_upload', array(SELECT t || repeat('t', 60) FROM generate_series(1, 32) AS t)
         FROM generate_series(1, 30) AS n RETURNING id`,
        [workspace, w.owner.id],
      ),
    );
    const key = await keyFor(w, ["media:read" as Scope], { workspaces: [workspace] });
    const seen = await walked(key.key, "find_media", { workspace_id: workspace }, "items");
    expect(seen.sort()).toEqual(made.rows.map((row) => row.id as string).sort());
  });

  it("gives list_posts fewer posts and a cursor to the rest", async () => {
    const channels: string[] = [];
    for (let n = 0; n < 20; n++)
      channels.push(await seedChannel(w.fx, workspace, "connected", `page-${n}`, "fixture_oauth"));
    const made: string[] = [];
    for (let n = 0; n < 50; n++) {
      const answer = await send(w, "POST", postsPath(workspace), {
        headers: { cookie: w.owner.cookie, ...idem() },
        body: { draft: { variants: channels.map((channel) => variantOf(channel, "😀".repeat(140))) } },
      });
      made.push((await dataOf(answer)).id as string);
    }
    const key = await keyFor(w, ["posts:read"], { workspaces: [workspace] });
    const args = { workspace_id: workspace, limit: 50 };
    const seen = await walked(key.key, "list_posts", args, "posts");
    expect(seen.sort()).toEqual(made.sort());
  });
});

describe("a text longer than one answer holds", () => {
  it("cuts the preview of a very long text instead of refusing it", async () => {
    const reader = await keyFor(w, ["posts:read"]);
    const answer = await call(w, reader.key, "validate_post", {
      workspace_id: w.ws,
      channel_ids: [w.channel],
      text: "v".repeat(100_000),
    });
    expect(fits(answer)).toEqual([false, true]);
    expect((parsed(answer) as { channels: { preview?: unknown }[] }).channels[0]?.preview).toBeDefined();
  });

  it("cuts a fetched text that is too long, says so and links the post", async () => {
    const id = await post(w.ws, w.channel, "f".repeat(60_000));
    const reader = await keyFor(w, ["posts:read"]);
    const answer = await call(w, reader.key, "fetch", { id });
    expect(fits(answer)).toEqual([false, true]);
    expect(parsed(answer)).toMatchObject({ truncated: true, url: expect.stringContaining(id) });
  });

  it("gives a text that several channels share only once, uncut", async () => {
    const channels = [w.channel];
    for (let n = 0; n < 2; n++)
      channels.push(await seedChannel(w.fx, w.ws, "connected", `mcp-shared-${n}`, "fixture_oauth"));
    const shared = "s".repeat(20_000);
    const made = await send(w, "POST", postsPath(w.ws), {
      headers: { cookie: w.owner.cookie, ...idem() },
      body: { draft: { variants: channels.map((channel) => variantOf(channel, shared)) } },
    });
    const reader = await keyFor(w, ["posts:read"]);
    const answer = await call(w, reader.key, "fetch", { id: (await dataOf(made)).id as string });
    expect(fits(answer)).toEqual([false, true]);
    expect(parsed(answer).text).toBe(shared);
    expect(parsed(answer).truncated).toBeUndefined();
  });
});

describe("a read while the store does not answer", () => {
  let slow: McpWorld;
  beforeAll(async () => {
    slow = await startMcpWorld({ mcpDeadlineMs: 1000 });
  }, 120_000);
  afterAll(() => slow.fx.close());

  it("answers unavailable at its deadline", async () => {
    const reader = await keyFor(slow, ["posts:read"]);
    const answer = await whileLocked(slow, "posts", () =>
      call(slow, reader.key, "list_posts", { workspace_id: slow.ws }),
    );
    expect(answer === "no answer" ? answer : answer.error?.code).toBe("unavailable");
  });
});

describe("what validate_post shows of each channel", () => {
  it("previews the text and the media in the order given, beside the counts", async () => {
    const media = await w.fx.admin(async (c) => {
      const made = await c.query<{ id: string }>(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256, byte_size)
         SELECT uuidv7(), $1::uuid, 'ws/' || $1::uuid::text || '/k/' || name || '/original', name, 'image/png', 'upload', $2,
                'ready', sha256(name::bytea), 10
         FROM (VALUES ('first.png'), ('second.png')) AS x(name) RETURNING id`,
        [w.ws, w.owner.id],
      );
      return made.rows.map((row) => row.id);
    });
    const reader = await keyFor(w, ["posts:read", "media:read" as Scope]);
    const reversed = [media[1], media[0]];
    const answer = await call(w, reader.key, "validate_post", {
      workspace_id: w.ws,
      channel_ids: [w.channel],
      text: "how it will read",
      media_ids: reversed,
    });
    expect(answer.error).toBeUndefined();
    const [channel] = (parsed(answer) as { channels: Record<string, unknown>[] }).channels;
    expect(channel).toMatchObject({ preview: { text: "how it will read", media_ids: reversed } });
    expect(channel).toHaveProperty("counts");
  });
});

describe("find_media by state and tag", () => {
  it("narrows to the state and the tag asked for and answers each item's tags", async () => {
    const workspace = await seedWorkspace(w.fx, w.org);
    await addWorkspaceMember(w.fx, workspace, w.owner.id, "owner");
    await w.fx.admin((c) =>
      c.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256, byte_size, tags)
         SELECT uuidv7(), $1::uuid, 'ws/' || $1::uuid::text || '/k/' || x.name || '/original', x.name, 'image/png',
                'upload', $2, x.state, CASE WHEN x.state = 'ready' THEN sha256(x.name::bytea) END, 10, x.tags
         FROM (VALUES ('menu.png', 'ready', ARRAY['summer']), ('cake.png', 'ready', ARRAY['winter']),
                      ('soup.png', 'pending_upload', ARRAY['summer'])) AS x(name, state, tags)`,
        [workspace, w.owner.id],
      ),
    );
    const key = await keyFor(w, ["media:read" as Scope], { workspaces: [workspace] });
    const answer = await call(w, key.key, "find_media", {
      workspace_id: workspace,
      state: "ready",
      tag: "summer",
    });
    expect(parsed(answer).items).toMatchObject([{ file_name: "menu.png", tags: ["summer"] }]);
    expect(parsed(answer).count).toBe(1);
  });
});

describe("get_post_status of the largest post", () => {
  // 100 channels, the longest state and zone names, and a full activity list by a person whose name is cut to its
  // longest in characters that count twice in an answer's length.
  it("answers in full, with every channel's state", async () => {
    const workspace = await seedWorkspace(w.fx, w.org);
    await addWorkspaceMember(w.fx, workspace, w.owner.id, "owner");
    const writerOfName = await signedUser(w.fx, "long-name");
    const channel = await seedChannel(w.fx, workspace, "connected", "largest-first", "fixture_oauth");
    const id = await post(workspace, channel, "the largest post");
    await w.fx.admin(async (c) => {
      await c.query(`UPDATE auth."user" SET name = repeat('😀', 300) WHERE id = $1`, [writerOfName.id]);
      await c.query("BEGIN");
      await c.query("SET LOCAL session_replication_role = replica");
      await c.query(
        `WITH made AS (INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id,
             display_name, connection_state)
           SELECT $1, 'fixture_oauth', 'profile', 'largest-' || n, 'largest', 'connected'
           FROM generate_series(1, 99) AS n RETURNING id)
         INSERT INTO app.post_variants (workspace_id, post_id, channel_id) SELECT $1, $2, id FROM made`,
        [workspace, id],
      );
      await c.query(
        `UPDATE app.post_variants SET schedule_state = 'scheduled', local_due = '2099-01-05 09:00',
           due_tz = 'America/Argentina/ComodRivadavia', due_at = '2099-01-05T12:00:00Z' WHERE post_id = $1`,
        [id],
      );
      await c.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
           frozen_snapshot_hash, requested_by, lease_seconds, fencing_token, part_index)
         SELECT v.workspace_id, v.id, v.channel_id, 'fixture_oauth', 'publish.fixture_oauth', 'publish',
           'unknown_external_state', 'possible', 'S', now(), now(), now() + interval '2 hours',
           'largest-' || v.id, p.current_version_id, decode(repeat('ab', 32), 'hex'), p.author_id, 60, 1, 0
         FROM app.post_variants v JOIN app.posts p ON p.id = v.post_id WHERE p.id = $1`,
        [id],
      );
      await c.query(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         SELECT v.workspace_id, v.post_id, 1 + n, 'save', v.snapshot, v.snapshot_hash, $2
         FROM app.post_versions v, generate_series(1, 30) AS n WHERE v.post_id = $1 AND v.version_no = 1`,
        [id, writerOfName.id],
      );
      await c.query("COMMIT");
    });
    const key = await keyFor(w, ["posts:read"], { workspaces: [workspace] });
    const answer = await call(w, key.key, "get_post_status", { workspace_id: workspace, post_id: id });
    expect(fits(answer)).toEqual([false, true]);
    const body = parsed(answer) as {
      targets: { state: string }[];
      activity: { entries: { actor: { name: string } }[]; has_more: boolean };
      truncated?: boolean;
    };
    expect(body.targets.map((target) => target.state)).toEqual(Array(100).fill("unknown_external_state"));
    expect([body.activity.entries.length, body.activity.has_more, body.truncated]).toEqual([
      20,
      true,
      undefined,
    ]);
    expect(body.activity.entries.filter((entry) => entry.actor.name === "😀".repeat(100))).toHaveLength(19);
  }, 60_000);
});

describe("a channel's defaults and an app's grant", () => {
  it("shows them on neither the channel answer nor list_channels", async () => {
    await w.fx.admin(async (c) => {
      const made = await c.query(
        `INSERT INTO app.snippets (workspace_id, kind, name, body, created_by)
         VALUES ($1, 'signature', 'Grant sign', 'Sent with care', $2) RETURNING id`,
        [w.ws, w.owner.id],
      );
      await c.query("UPDATE app.channels SET default_signature_id = $2 WHERE id = $1", [
        w.channel,
        made.rows[0].id,
      ]);
    });
    const clientId = await seedClient(w, { scopes: ["channels:read", "offline_access"] });
    const { access } = await issue(w, w.owner, {
      clientId,
      workspaceIds: [w.ws],
      scope: "channels:read",
      resource: API,
    });
    const read = await send(w, "GET", `/api/v1/workspaces/${w.ws}/channels`, { headers: bearer(access) });
    const listed = await call(w, await tokenFor(w, w.owner, [w.ws], ["channels:read"]), "list_channels", {
      workspace_id: w.ws,
    });
    expect([read.status, listed.isError]).toEqual([200, false]);
    const text = (await read.text()) + listed.text;
    expect(text).toContain(w.channel);
    expect(text).not.toContain("Sent with care");
    expect(text).not.toContain("default_");
  });
});

describe("find_media", () => {
  it("lists only the workspace's items, with no link of any kind, and refuses another workspace", async () => {
    await w.fx.admin((c) =>
      c.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256, byte_size)
         SELECT uuidv7(), x.ws, 'ws/' || x.ws::text || '/k/1/original', x.name, 'image/png', 'upload', $3, 'ready',
                sha256(x.name::bytea), 10
         FROM (VALUES ($1::uuid, 'in-a.png'), ($2::uuid, 'in-b.png')) AS x(ws, name)`,
        [w.ws, w.wsB, w.owner.id],
      ),
    );
    const key = await keyFor(w, ["media:read" as Scope], { workspaces: [w.ws] });
    const own = await call(w, key.key, "find_media", { workspace_id: w.ws, q: "in-" });
    const other = await call(w, key.key, "find_media", { workspace_id: w.wsB, q: "in-" });
    expect(own.data?.items?.map((i) => i.file_name)).toEqual(["in-a.png"]);
    expect(own.body).not.toMatch(/https?:\/\/|"url"|signature/i);
    expect(other.error?.code).toBe("not_found");
  });
});
