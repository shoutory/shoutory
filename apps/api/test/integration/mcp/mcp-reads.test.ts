import type { Scope } from "@shoutory/core/authz/scopes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Called,
  call,
  keyFor,
  type McpWorld,
  startMcpWorld,
  UNKNOWN_ID,
} from "../../support/mcp-world.js";
import { dataOf, idem, postsPath, send, variantOf } from "../../support/public-posts-world.js";
import { addWorkspaceMember, seedChannel, seedWorkspace } from "../../support/tenancy.js";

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
