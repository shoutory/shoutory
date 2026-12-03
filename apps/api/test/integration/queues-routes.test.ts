import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The queue routes: who may call each (reads need posts.view, writes posts.edit), what another workspace's queue
// answers, the key check of the POST routes and the one slot a member may name.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let other: string;
let channel: string;
let foreignQueue: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS: [string, string][] = [
  ["owner", "owner"],
  ["admin", "admin"],
  ["editor", "editor"],
  ["approver", "approver"],
  ["viewer", "viewer"],
];

let keyNo = 0;
const key = () => `queue-key-${++keyNo}`;
const send = (
  who: User,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fx.request(path, {
    method,
    headers: { cookie: who.cookie, ...headers },
    ...(body === undefined ? {} : { body }),
  });
const base = (workspace: string) => `/api/v1/workspaces/${workspace}`;
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, local_time: "09:00" }));
const queueBody = (channels: string[], version?: number) => ({
  name: "Morning posts",
  tz: "Europe/Berlin",
  slots: EVERY_DAY,
  channel_ids: channels,
  ...(version === undefined ? {} : { version }),
});
async function makeQueue(workspace: string, who: User, channels: string[]): Promise<string> {
  const made = await send(who, "POST", `${base(workspace)}/queues`, queueBody(channels), {
    "idempotency-key": key(),
  });
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}
async function makePost(workspace: string, who: User, target: string): Promise<string> {
  const variant = {
    channel_id: target,
    locale: null,
    post_type: "text",
    text: "queued",
    parts: [],
    settings: {},
    media: [],
  };
  const made = await send(who, "POST", `${base(workspace)}/posts`, { draft: { variants: [variant] } });
  return (await dataOf(made)).id as string;
}

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "queue-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const [name, role] of SEATS) {
    users[name] = await signedUser(fx, `queue-${name}`);
    await addWorkspaceMember(fx, ws, user(name).id, role);
  }
  users.foreign = await signedUser(fx, "queue-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "queue-c1", "fixture_oauth");
  const otherChannel = await seedChannel(fx, other, "connected", "queue-other", "fixture_oauth");
  foreignQueue = await makeQueue(other, user("foreign"), [otherChannel]);
});
afterAll(() => fx.close());
// A workspace holds at most 50 queues, which the table of calls below would reach.
afterEach(() =>
  fx.admin(async (client) => {
    await client.query("UPDATE app.posts SET queue_id = NULL, queue_slot_at = NULL WHERE workspace_id = $1", [
      ws,
    ]);
    await client.query("DELETE FROM app.queues WHERE workspace_id = $1", [ws]);
  }),
);

interface Route {
  readonly name: string;
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: (queueId: string, post: string) => string;
  readonly body?: (queueId: string, post: string) => unknown;
  readonly headers?: Record<string, string>;
  readonly write: boolean;
}
const ROUTES: readonly Route[] = [
  { name: "list queues", method: "GET", path: () => "/queues", write: false },
  { name: "queue impact", method: "GET", path: (q) => `/queues/${q}/impact`, write: false },
  {
    name: "next free slots",
    method: "GET",
    path: (q, post) => `/queues/${q}/free-slots?post_id=${post}`,
    write: false,
  },
  {
    name: "create queue",
    method: "POST",
    path: () => "/queues",
    body: () => queueBody([channel]),
    write: true,
  },
  {
    name: "update queue",
    method: "PUT",
    path: (q) => `/queues/${q}`,
    body: () => queueBody([channel], 1),
    write: true,
  },
  {
    name: "delete queue",
    method: "DELETE",
    path: (q) => `/queues/${q}`,
    headers: { "if-match": '"1"' },
    write: true,
  },
  { name: "pause queue", method: "POST", path: (q) => `/queues/${q}/pause`, body: () => ({}), write: true },
  { name: "resume queue", method: "POST", path: (q) => `/queues/${q}/resume`, body: () => ({}), write: true },
  {
    name: "add to queue",
    method: "POST",
    path: (_q, post) => `/posts/${post}/queue`,
    body: (q) => ({ queue_id: q }),
    write: true,
  },
];
const routeNamed = (name: string): Route => {
  const found = ROUTES.find((route) => route.name === name);
  if (!found) throw new Error(`no route ${name}`);
  return found;
};
const call = (who: User, route: Route, workspace: string, queueId: string, post: string, headers = {}) =>
  send(who, route.method, `${base(workspace)}${route.path(queueId, post)}`, route.body?.(queueId, post), {
    ...(route.method === "POST" ? { "idempotency-key": key() } : {}),
    ...route.headers,
    ...headers,
  });

const stored = (queueId: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT q.version, q.paused_at, (SELECT count(*) FROM app.queue_slot_claims c WHERE c.queue_id = q.id)::int AS claims
           FROM app.queues q WHERE q.id = $1`,
          [queueId],
        )
      ).rows[0],
  );

describe("who may call the queue routes", () => {
  const ALL = SEATS.map(([seat]) => seat);
  const EDIT: Record<string, boolean> = {
    owner: true,
    admin: true,
    editor: true,
    approver: false,
    viewer: false,
  };
  const cases = ROUTES.flatMap((route) =>
    ALL.map((seat) => [route.name, seat, route.write && !EDIT[seat] ? 403 : 0] as const),
  );
  it.each(cases)("%s: %s answers %i (0 means allowed)", async (name, seat, status) => {
    const route = routeNamed(name);
    const target = await makeQueue(ws, user("owner"), [channel]);
    const post = await makePost(ws, user("editor"), channel);
    const before = await stored(target);
    const answered = await call(user(seat), route, ws, target, post);
    if (status === 403) {
      expect(answered.status).toBe(403);
      expect((await errorOf(answered))?.code).toBe("forbidden");
      expect(await stored(target)).toEqual(before);
      return;
    }
    expect(answered.status).toBeLessThan(300);
  });
});

describe("another workspace's queue", () => {
  const MARK = "marked-queue";
  const OWNED = ROUTES.filter((route) =>
    `${route.path(MARK, "p")}${JSON.stringify(route.body?.(MARK, "p"))}`.includes(MARK),
  );
  it.each(OWNED.map((route) => route.name))(
    "%s: answers not_found like a missing id and changes nothing",
    async (name) => {
      const route = routeNamed(name);
      const post = await makePost(ws, user("editor"), channel);
      const before = await stored(foreignQueue);
      const through = await call(user("editor"), route, ws, foreignQueue, post);
      const missing = await call(user("editor"), route, ws, randomUUID(), post);
      const shape = async (answered: Response) => [answered.status, (await errorOf(answered))?.code];
      const [foreign, gone] = [await shape(through), await shape(missing)];
      expect(foreign).toEqual(gone);
      expect(foreign[0]).toBe(404);
      expect(await stored(foreignQueue)).toEqual(before);
      const own = await makeQueue(ws, user("owner"), [channel]);
      expect((await call(user("editor"), route, ws, own, post)).status).toBeLessThan(300);
    },
  );
});

describe("the Idempotency-Key check of the POST routes", () => {
  const POSTS = ROUTES.filter((route) => route.method === "POST").map((route) => route.name);
  it.each(POSTS)("%s: a missing key is 400 idempotency_key_required and changes nothing", async (name) => {
    const route = routeNamed(name);
    const target = await makeQueue(ws, user("owner"), [channel]);
    const post = await makePost(ws, user("editor"), channel);
    const before = await stored(target);
    const refused = await send(
      user("owner"),
      "POST",
      `${base(ws)}${route.path(target, post)}`,
      route.body?.(target, post),
    );
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      400,
      "validation_failed",
      "idempotency_key_required",
    ]);
    expect(await stored(target)).toEqual(before);
  });
});

const remove = (who: User, id: string, headers: Record<string, string> = { "if-match": '"1"' }) =>
  send(who, "DELETE", `${base(ws)}/queues/${id}`, undefined, headers);
const auditRows = (id: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          "SELECT metadata FROM app.audit_logs WHERE action = 'queue.deleted' AND resource_id = $1",
          [id],
        )
      ).rows,
  );

describe("deleting a queue", () => {
  it("no session is 401 and the queue stays", async () => {
    const target = await makeQueue(ws, user("owner"), [channel]);
    const answered = await fx.request(`${base(ws)}/queues/${target}`, {
      method: "DELETE",
      headers: { "if-match": '"1"' },
    });
    expect(answered.status).toBe(401);
    expect(await stored(target)).toBeDefined();
  });

  it("an editor deletes it: 204, one audit row with the name and the unlinked count, and a replay is 404", async () => {
    const target = await makeQueue(ws, user("owner"), [channel]);
    const post = await makePost(ws, user("editor"), channel);
    await fx.admin((client) =>
      client.query("UPDATE app.posts SET queue_id = $2 WHERE id = $1", [post, target]),
    );
    const done = await remove(user("editor"), target);
    expect(done.status).toBe(204);
    expect(await stored(target)).toBeUndefined();
    expect((await auditRows(target)).map((row) => row.metadata)).toEqual([
      { name: "Morning posts", unlinked: 1 },
    ]);
    const again = await remove(user("editor"), target);
    expect([again.status, (await errorOf(again))?.code]).toEqual([404, "not_found"]);
  });
});

describe("what a queue delete refuses", () => {
  it("a stale version is 409 version_changed and the queue stays; a missing If-Match is 428", async () => {
    const target = await makeQueue(ws, user("owner"), [channel]);
    const stale = await remove(user("editor"), target, { "if-match": '"7"' });
    const error = await errorOf(stale);
    expect([stale.status, error?.code, error?.details?.reason]).toEqual([409, "conflict", "version_changed"]);
    const bare = await remove(user("editor"), target, {});
    expect(bare.status).toBe(428);
    expect(await stored(target)).toBeDefined();
  });

  it("a queue with an evergreen pool is 409 has_pool and nothing is deleted", async () => {
    const target = await makeQueue(ws, user("owner"), [channel]);
    await fx.admin((client) =>
      client.query(
        "INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by) VALUES ($1, $2, 30, $3)",
        [ws, target, user("owner").id],
      ),
    );
    const refused = await remove(user("editor"), target);
    expect([refused.status, (await errorOf(refused))?.details?.reason]).toEqual([409, "has_pool"]);
    expect(await stored(target)).toBeDefined();
  });
});

describe("the slot a member names", () => {
  it("a slot_at that is no occurrence of the queue is refused and claims nothing", async () => {
    const target = await makeQueue(ws, user("owner"), [channel]);
    const post = await makePost(ws, user("editor"), channel);
    const notASlot = new Date(Math.floor(Date.now() / 1000) * 1000 + 3 * 86_400_000 + 17_000).toISOString();
    const refused = await send(
      user("editor"),
      "POST",
      `${base(ws)}/posts/${post}/queue`,
      { queue_id: target, slot_at: notASlot },
      { "idempotency-key": key() },
    );
    expect(refused.status).toBe(422);
    expect((await stored(target))?.claims).toBe(0);
  });

  it("the same Idempotency-Key replayed on add to queue returns the first answer and leaves one claim", async () => {
    const target = await makeQueue(ws, user("owner"), [channel]);
    const post = await makePost(ws, user("editor"), channel);
    const same = { "idempotency-key": key() };
    const add = () =>
      send(user("editor"), "POST", `${base(ws)}/posts/${post}/queue`, { queue_id: target }, same);
    const first = await add();
    const replay = await add();
    expect([first.status, replay.status]).toEqual([200, 200]);
    expect(await dataOf(replay)).toEqual(await dataOf(first));
    expect((await stored(target))?.claims).toBe(1);
  });
});
