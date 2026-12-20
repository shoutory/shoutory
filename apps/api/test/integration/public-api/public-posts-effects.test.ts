import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import {
  bearer,
  CANARY,
  dataOf,
  errorOf,
  idem,
  type Minted,
  mintKey,
  type Planted,
  plantOperation,
  plantPost,
  postsPath,
  send,
  startWorld,
  variantOf,
  type World,
} from "../../support/public-posts-world.js";

// What a key does through the public post routes: the answers it gets, the post it leaves behind and the one contract
// of DELETE, which asks a provider only for a post that was published.
let w: World;
let key: Minted;
beforeAll(async () => {
  w = await startWorld();
  key = await mintKey(w, ["posts:read", "drafts:create", "posts:delete"]);
}, 120_000);
afterAll(() => w.fx.close());

const ifMatch = (p: Planted) => ({ "if-match": `"${p.version}"` });
const remove = (p: Planted, headers: Record<string, string> = {}) =>
  send(w, "DELETE", postsPath(p.workspace, `/${p.post}`), {
    headers: { ...bearer(key.key), ...idem(), ...ifMatch(p), ...headers },
  });
const row = async (post: string) =>
  w.fx.admin(
    async (client) =>
      (await client.query("SELECT deleted_at, origin, origin_principal FROM app.posts WHERE id = $1", [post]))
        .rows[0],
  );

describe("DELETE of a post", () => {
  it("answers 202 with the operation ids for a published post and asks the provider through the ledger", async () => {
    const p = await plantPost(w, "published");
    const answer = await remove(p);
    expect(answer.status).toBe(202);
    const data = await dataOf(answer);
    expect(data.operation_ids).toHaveLength(1);
    expect(typeof data.state).toBe("string");
    const kinds = await w.fx.admin((c) =>
      c.query("SELECT kind FROM app.operations WHERE variant_id = $1 ORDER BY created_at", [p.variant]),
    );
    expect(kinds.rows.map((r) => r.kind)).toEqual(["publish", "delete"]);
  });

  it("answers 204 for a never-published post, 204 again on a repeat, and shows no row to a read", async () => {
    const p = await plantPost(w, "scheduled");
    expect((await remove(p)).status).toBe(204);
    expect((await row(p.post))?.deleted_at).not.toBeNull();
    expect((await remove(p)).status).toBe(204);
    const read = await send(w, "GET", postsPath(p.workspace, `/${p.post}`), { headers: bearer(key.key) });
    expect(read.status).toBe(404);
  });

  it("answers 404 for an id that never existed and for a post of another workspace", async () => {
    const foreign = await plantPost(w, "draft", { workspace: w.other });
    const unknown = { ...foreign, post: randomUUID(), workspace: w.ws };
    const inOther = { ...foreign, workspace: w.ws };
    expect((await remove(unknown)).status).toBe(404);
    expect((await remove(inOther)).status).toBe(404);
    expect((await row(foreign.post))?.deleted_at).toBeNull();
  });

  it("answers 409 when a target ever had an operation but was not published", async () => {
    const p = await plantPost(w, "scheduled");
    await plantOperation(w, p, w.channel, "failed");
    const answer = await remove(p);
    expect([answer.status, (await errorOf(answer))?.code]).toEqual([409, "conflict"]);
    expect((await row(p.post))?.deleted_at).toBeNull();
  });

  it("answers 428 without If-Match, 412 with a stale one, and 400 without an Idempotency-Key", async () => {
    const p = await plantPost(w, "draft");
    const at = postsPath(p.workspace, `/${p.post}`);
    const base = { ...bearer(key.key), ...idem() };
    const none = await send(w, "DELETE", at, { headers: base });
    const stale = await send(w, "DELETE", at, { headers: { ...base, "if-match": `"${randomUUID()}"` } });
    const keyless = await send(w, "DELETE", at, { headers: { ...bearer(key.key), ...ifMatch(p) } });
    expect([none.status, stale.status, keyless.status]).toEqual([428, 412, 400]);
    expect((await errorOf(keyless))?.details?.reason).toBe("idempotency_key_required");
    expect((await row(p.post))?.deleted_at).toBeNull();
  });
});

describe("scheduling through a key", () => {
  it("schedules a draft at a local time, answers the state, replays the same answer, and takes it back", async () => {
    const scheduler = await mintKey(w, ["posts:schedule", "posts:read"]);
    const p = await plantPost(w, "draft");
    const at = postsPath(p.workspace, `/${p.post}`);
    const same = idem();
    const call = (rest: string, body: unknown, headers = idem()) =>
      send(w, "POST", `${at}/${rest}`, { headers: { ...bearer(scheduler.key), ...headers }, body });
    const first = await call("schedule", { local_due: "2099-01-05T09:00", due_tz: "UTC" }, same);
    const replay = await call("schedule", { local_due: "2099-01-05T09:00", due_tz: "UTC" }, same);
    expect([first.status, replay.status, replay.headers.get("idempotent-replayed")]).toEqual([
      200,
      200,
      "true",
    ]);
    const data = await dataOf(first);
    expect([data.state, data.outcome, data.due_at]).toEqual([
      "scheduled",
      "scheduled",
      "2099-01-05T09:00:00Z",
    ]);
    expect(await dataOf(replay)).toEqual(data);
    const undone = await call("unschedule", {});
    expect([undone.status, (await dataOf(undone)).state]).toEqual([200, "draft"]);
  });
});

const editor = () => mintKey(w, ["drafts:create", "posts:read"]);
const edit = (p: Planted, k: Minted | null, method: string, rest: string, headers: Record<string, string>) =>
  send(w, method, `${postsPath(p.workspace, `/${p.post}`)}${rest}`, {
    headers: { ...(k ? bearer(k.key) : {}), ...headers },
    body: { draft: { variants: [{ ...variantOf(w.channel), text: "Edited by a key" }] } },
  });
const versionOf = async (p: Planted) =>
  (await w.fx.admin((c) => c.query("SELECT current_version_id AS v FROM app.posts WHERE id = $1", [p.post])))
    .rows[0]?.v as string;

describe("changing a post through a key", () => {
  it("PATCH answers 428 without If-Match, 412 with a stale one that keeps the newer version, and 200 with a new ETag", async () => {
    const k = await editor();
    const p = await plantPost(w, "draft");
    const none = await edit(p, k, "PATCH", "", {});
    const stale = await edit(p, k, "PATCH", "", { "if-match": `"${randomUUID()}"` });
    expect([none.status, stale.status, await versionOf(p)]).toEqual([428, 412, p.version]);
    const done = await edit(p, k, "PATCH", "", ifMatch(p));
    const data = await dataOf(done);
    expect([done.status, data.version_id === p.version, done.headers.get("etag")]).toEqual([
      200,
      false,
      `"${data.version_id}"`,
    ]);
    expect(data.pending_changes).toEqual([]);
    expect(await versionOf(p)).toBe(data.version_id);
  });

  it("serves the same PATCH to a session, and save and restore stay closed to a key", async () => {
    const k = await editor();
    const p = await plantPost(w, "draft");
    const bySession = await edit(p, null, "PATCH", "", { cookie: w.editor.cookie, ...ifMatch(p) });
    const save = await edit(p, k, "POST", "/save", { ...idem(), ...ifMatch(p) });
    const restore = await send(
      w,
      "POST",
      `${postsPath(p.workspace, `/${p.post}`)}/versions/${p.version}/restore`,
      {
        headers: { ...bearer(k.key), ...idem(), ...ifMatch(p) },
      },
    );
    expect([bySession.status, save.status, restore.status]).toEqual([200, 401, 401]);
  });

  it("answers a foreign post with 404 and a key without drafts:create with 403", async () => {
    const k = await editor();
    const foreign = await plantPost(w, "draft", { workspace: w.other });
    const mine = await plantPost(w, "draft");
    const reader = await mintKey(w, ["posts:read"]);
    const refused = await edit(mine, reader, "PATCH", "", ifMatch(mine));
    const absent = await edit({ ...foreign, workspace: w.ws }, k, "PATCH", "", ifMatch(foreign));
    expect([refused.status, absent.status]).toEqual([403, 404]);
  });
});

describe("what a public answer holds", () => {
  it("never carries provider_refs, on a read, a list, a DELETE answer or its replay", async () => {
    const p = await plantPost(w, "published");
    const replayKey = idem();
    const asRead = await send(w, "GET", postsPath(p.workspace, `/${p.post}`), { headers: bearer(key.key) });
    const asList = await send(w, "GET", postsPath(p.workspace), { headers: bearer(key.key) });
    const first = await remove(p, replayKey);
    const replay = await remove(p, replayKey);
    const replayed = replay.headers.get("idempotent-replayed");
    expect([first.status, replay.status, replayed]).toEqual([202, 202, "true"]);
    const text = (await Promise.all([asRead, asList, first, replay].map((a) => a.text()))).join("\n");
    expect(text).not.toContain("provider_refs");
    expect(leaks(text, [CANARY])).toEqual([]);
  });

  it("answers a read with the state, the version as ETag and the variant settings, and a list with a signed cursor", async () => {
    const p = await plantPost(w, "scheduled");
    const read = await send(w, "GET", postsPath(p.workspace, `/${p.post}`), { headers: bearer(key.key) });
    expect([read.status, await errorOf(read)]).toEqual([200, undefined]);
    const data = await dataOf(read);
    expect([read.status, data.state, read.headers.get("etag")]).toEqual([200, "scheduled", `"${p.version}"`]);
    expect(data.variants).toMatchObject([{ settings: {}, media: [] }]);
    const list = await send(w, "GET", `${postsPath(p.workspace)}?limit=1`, { headers: bearer(key.key) });
    const page = (await list.json()) as { data: { id: string }[]; meta: { next_cursor: string | null } };
    expect([list.status, page.data.length, typeof page.meta.next_cursor]).toEqual([200, 1, "string"]);
    const next = await send(w, "GET", `${postsPath(p.workspace)}?limit=1&cursor=${page.meta.next_cursor}`, {
      headers: bearer(key.key),
    });
    expect(next.status).toBe(200);
  });

  it("answers a create with 201, a Location header and the public state", async () => {
    const answer = await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(key.key), ...idem() },
      body: { draft: { variants: [variantOf(w.channel)] } },
    });
    const data = await dataOf(answer);
    expect(answer.status).toBe(201);
    expect(answer.headers.get("location")).toBe(postsPath(w.ws, `/${data.id}`));
    expect(data.state).toBe("draft");
  });
});

describe("the origin of a post", () => {
  it("is api with the key id for a key, taken from the principal and never from a header, and ui with no principal for a session", async () => {
    const forged = { "x-shoutory-origin": "ui", "x-origin": "ui", "user-agent": "shoutory-web/1" };
    const viaKey = await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(key.key), ...forged, ...idem() },
      body: { draft: { variants: [variantOf(w.channel)] } },
    });
    const viaSession = await plantPost(w, "draft");
    const made = await dataOf(viaKey);
    expect(await row(made.id as string)).toMatchObject({ origin: "api", origin_principal: key.id });
    expect(await row(viaSession.post)).toMatchObject({ origin: "ui", origin_principal: null });
  });
});
