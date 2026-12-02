import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { fillPools } from "../../src/jobs/evergreen-fill.js";
import { createLogger } from "../../src/logging/logger.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The evergreen routes: who may call each (reads need posts.view, writes posts.edit), what another workspace's ids
// answer, the key check of the POST routes, and the audit row each write leaves.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let other: string;
let channel: string;
let theirChannel: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
const MAY_EDIT: Record<string, boolean> = {
  owner: true,
  admin: true,
  editor: true,
  approver: false,
  viewer: false,
};

let keyNo = 0;
const key = () => `evergreen-key-${++keyNo}`;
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
const pools = (workspace: string) => `${base(workspace)}/evergreen-pools`;
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;

async function makeQueue(workspace: string, who: User, channels: string[]): Promise<string> {
  const made = await send(
    who,
    "POST",
    `${base(workspace)}/queues`,
    {
      name: "Evergreen queue",
      tz: "Europe/Berlin",
      slots: [{ weekday: 1, local_time: "09:00" }],
      channel_ids: channels,
    },
    { "idempotency-key": key() },
  );
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}
// A post that went out once, which is the only kind a pool takes.
async function publishedPost(
  workspace: string,
  author: User,
  target: string,
  text = "evergreen",
): Promise<string> {
  return fx.admin(async (client) => {
    const post = await client.query(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, published_at)
       VALUES ($1, 'user', $2, 'published', now() - interval '40 days') RETURNING id`,
      [workspace, author.id],
    );
    const snapshot = JSON.stringify({
      draft: {
        variants: [
          { channel_id: target, locale: null, post_type: "text", text, parts: [], settings: {}, media: [] },
        ],
      },
    });
    const version = await client.query(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, 1, 'published', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
      [workspace, post.rows[0].id, snapshot, author.id],
    );
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [
      post.rows[0].id,
      version.rows[0].id,
    ]);
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, "text", schedule_state, due_at, local_due,
         due_tz, frozen_version_id, published_at)
       VALUES ($1, $2, $3, 'evergreen', 'settled', now() - interval '40 days', now()::timestamp, 'UTC', $4,
         now() - interval '40 days')`,
      [workspace, post.rows[0].id, target, version.rows[0].id],
    );
    return post.rows[0].id as string;
  });
}

interface World {
  queue: string;
  pool: string;
  version: number;
  item: string;
  post: string;
}
// A pool with one item in it, and one more published post that is in no pool.
async function plant(workspace = ws, owner = "owner", target = channel): Promise<World> {
  const who = user(owner);
  const queue = await makeQueue(workspace, who, [target]);
  const made = await send(
    who,
    "POST",
    pools(workspace),
    { queue_id: queue, min_gap_days: 30 },
    { "idempotency-key": key() },
  );
  expect(made.status, fx.logged.slice(-2).join("\n")).toBe(201);
  const pool = await dataOf(made);
  const joined = await send(
    who,
    "POST",
    `${pools(workspace)}/${pool.id}/items`,
    { post_id: await publishedPost(workspace, who, target) },
    { "idempotency-key": key() },
  );
  expect(joined.status, fx.logged.slice(-2).join("\n")).toBe(201);
  return {
    queue,
    pool: pool.id as string,
    version: pool.version as number,
    item: (await dataOf(joined)).id as string,
    post: await publishedPost(workspace, who, target),
  };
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
  const founder = await signedUser(fx, "evergreen-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seatName of SEATS) {
    users[seatName] = await signedUser(fx, `evergreen-${seatName}`);
    await addWorkspaceMember(fx, ws, user(seatName).id, seatName);
  }
  users.foreign = await signedUser(fx, "evergreen-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "evergreen-c1", "fixture_oauth");
  theirChannel = await seedChannel(fx, other, "connected", "evergreen-c2", "fixture_oauth");
});
afterAll(() => fx.close());
afterEach(() =>
  fx.admin(async (client) => {
    await client.query("DELETE FROM app.evergreen_items WHERE workspace_id = ANY ($1::uuid[])", [
      [ws, other],
    ]);
    await client.query(
      "UPDATE app.posts SET queue_id = NULL, queue_slot_at = NULL WHERE workspace_id = ANY ($1::uuid[])",
      [[ws, other]],
    );
    await client.query("DELETE FROM app.queues WHERE workspace_id = ANY ($1::uuid[])", [[ws, other]]);
    await client.query("DELETE FROM app.post_variants WHERE workspace_id = ANY ($1::uuid[])", [[ws, other]]);
    await client.query(
      "UPDATE app.posts SET current_version_id = NULL WHERE workspace_id = ANY ($1::uuid[])",
      [[ws, other]],
    );
    await client.query("DELETE FROM app.post_versions WHERE workspace_id = ANY ($1::uuid[])", [[ws, other]]);
    await client.query("DELETE FROM app.posts WHERE workspace_id = ANY ($1::uuid[])", [[ws, other]]);
  }),
);

interface Route {
  readonly name: string;
  readonly write: boolean;
  readonly call: (who: User, world: World, workspace: string) => Promise<Response>;
}
const ROUTES: readonly Route[] = [
  { name: "list pools", write: false, call: (who, _world, workspace) => send(who, "GET", pools(workspace)) },
  {
    name: "create pool",
    write: true,
    call: async (who, _world, workspace) =>
      send(
        who,
        "POST",
        pools(workspace),
        { queue_id: await makeQueue(workspace, user("owner"), [channel]), min_gap_days: 14 },
        { "idempotency-key": key() },
      ),
  },
  {
    name: "update pool",
    write: true,
    call: (who, world, workspace) =>
      send(who, "PUT", `${pools(workspace)}/${world.pool}`, { min_gap_days: 21, version: world.version }),
  },
  {
    name: "delete pool",
    write: true,
    call: (who, world, workspace) => send(who, "DELETE", `${pools(workspace)}/${world.pool}`),
  },
  {
    name: "add item",
    write: true,
    call: (who, world, workspace) =>
      send(
        who,
        "POST",
        `${pools(workspace)}/${world.pool}/items`,
        { post_id: world.post },
        { "idempotency-key": key() },
      ),
  },
  {
    name: "remove item",
    write: true,
    call: (who, world, workspace) =>
      send(who, "DELETE", `${pools(workspace)}/${world.pool}/items/${world.item}`),
  },
];
const routeNamed = (name: string): Route => {
  const found = ROUTES.find((route) => route.name === name);
  if (!found) throw new Error(`no route ${name}`);
  return found;
};

const poolState = (pool: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT p.min_gap_days, p.version, (SELECT count(*)::int FROM app.evergreen_items i WHERE i.pool_id = p.id) AS items
           FROM app.evergreen_pools p WHERE p.id = $1`,
          [pool],
        )
      ).rows[0],
  );

describe("who may call the evergreen routes", () => {
  const CASES = ROUTES.flatMap((route) => SEATS.map((seatName) => [route.name, seatName] as const));
  it.each(CASES)(
    "%s: %s is allowed or answers 403 by the permission the route needs",
    async (name, seatName) => {
      const route = routeNamed(name);
      const world = await plant();
      const answered = await route.call(user(seatName), world, ws);
      if (route.write && !MAY_EDIT[seatName]) {
        expect([answered.status, (await errorOf(answered))?.code]).toEqual([403, "forbidden"]);
        expect(await poolState(world.pool)).toEqual({ min_gap_days: 30, version: 1, items: 1 });
      } else {
        expect(answered.status).toBeLessThan(300);
      }
    },
  );
});

describe("what the evergreen routes answer for another workspace's ids", () => {
  const FOREIGN = ["update pool", "delete pool", "add item", "remove item"];
  it.each(FOREIGN)(
    "%s answers not_found for a pool of another workspace and changes nothing",
    async (name) => {
      const theirs = await plant(other, "foreign", theirChannel);
      const answered = await routeNamed(name).call(user("owner"), theirs, ws);
      expect([answered.status, (await errorOf(answered))?.code]).toEqual([404, "not_found"]);
      expect(await poolState(theirs.pool)).toEqual({ min_gap_days: 30, version: 1, items: 1 });
    },
  );

  it("adding another workspace's post, or a pool on another workspace's queue, answers not_found", async () => {
    const mine = await plant();
    const theirs = await plant(other, "foreign", theirChannel);
    const post = await send(
      user("owner"),
      "POST",
      `${pools(ws)}/${mine.pool}/items`,
      { post_id: theirs.post },
      { "idempotency-key": key() },
    );
    const pool = await send(
      user("owner"),
      "POST",
      pools(ws),
      { queue_id: theirs.queue, min_gap_days: 30 },
      { "idempotency-key": key() },
    );
    expect([post.status, pool.status]).toEqual([404, 404]);
    expect((await poolState(mine.pool))?.items).toBe(1);
  });

  it("a pool listed in one workspace is never listed in the other", async () => {
    await plant();
    const theirs = await plant(other, "foreign", theirChannel);
    const listed = await send(user("foreign"), "GET", pools(other));
    expect(((await dataOf(listed)) as unknown as { id: string }[]).map((row) => row.id)).toEqual([
      theirs.pool,
    ]);
  });
});

describe("a published post that still holds a variable", () => {
  it("add item answers 422 variant_invalid naming the variables and adds nothing", async () => {
    const world = await plant();
    const post = await publishedPost(ws, user("owner"), channel, "Hello {{name}}");
    const answered = await send(
      user("owner"),
      "POST",
      `${pools(ws)}/${world.pool}/items`,
      { post_id: post },
      { "idempotency-key": key() },
    );
    const error = await errorOf(answered);
    expect([answered.status, error?.details?.reason, error?.details?.issues]).toEqual([
      422,
      "variant_invalid",
      [{ variant: 0, key: "text", reason: "variable_unresolved", names: ["name"] }],
    ]);
    expect((await poolState(world.pool))?.items).toBe(1);
  });
});

describe("the key, the replay and the version of a write", () => {
  it("a create or an add without an Idempotency-Key is 400 idempotency_key_required and writes nothing", async () => {
    const world = await plant();
    const queue = await makeQueue(ws, user("owner"), [channel]);
    const refused = [
      await send(user("owner"), "POST", pools(ws), { queue_id: queue, min_gap_days: 30 }),
      await send(user("owner"), "POST", `${pools(ws)}/${world.pool}/items`, { post_id: world.post }),
    ];
    for (const answer of refused) {
      expect([answer.status, (await errorOf(answer))?.details?.reason]).toEqual([
        400,
        "idempotency_key_required",
      ]);
    }
    expect((await poolState(world.pool))?.items).toBe(1);
  });

  it("the same key and body replay the first answer and make one pool, one item", async () => {
    const queue = await makeQueue(ws, user("owner"), [channel]);
    const sameKey = { "idempotency-key": key() };
    const body = { queue_id: queue, min_gap_days: 30 };
    const first = await send(user("owner"), "POST", pools(ws), body, sameKey);
    const again = await send(user("owner"), "POST", pools(ws), body, sameKey);
    expect([first.status, again.status]).toEqual([201, 201]);
    const poolId = (await dataOf(first)).id;
    expect((await dataOf(again)).id).toBe(poolId);
    const made = await fx.admin((client) =>
      client.query("SELECT id FROM app.evergreen_pools WHERE workspace_id = $1", [ws]),
    );
    expect(made.rowCount).toBe(1);
    const audited = await fx.admin((client) =>
      client.query(
        "SELECT 1 FROM app.audit_logs WHERE action = 'evergreen.pool_created' AND resource_id = $1",
        [poolId],
      ),
    );
    expect(audited.rowCount).toBe(1);
  });

  it("a change that names a stale version answers 409 conflict and changes nothing", async () => {
    const world = await plant();
    const stale = await send(user("owner"), "PUT", `${pools(ws)}/${world.pool}`, {
      min_gap_days: 5,
      version: world.version + 7,
    });
    expect([stale.status, (await errorOf(stale))?.code]).toEqual([409, "conflict"]);
    expect(await poolState(world.pool)).toEqual({ min_gap_days: 30, version: 1, items: 1 });
  });
});

describe("the next picks a listed pool shows", () => {
  const listed = async (): Promise<{
    next_picks: { slot: string; item_id: string }[];
    held_back: unknown[];
  }> =>
    (
      (await dataOf(await send(user("owner"), "GET", pools(ws)))) as unknown as {
        next_picks: { slot: string; item_id: string }[];
        held_back: unknown[];
      }[]
    )[0] as never;
  const madeAt = async () =>
    (
      await fx.admin((client) =>
        client.query(
          "SELECT queue_slot_at FROM app.posts WHERE workspace_id = $1 AND origin = 'evergreen' ORDER BY queue_slot_at",
          [ws],
        ),
      )
    ).rows.map((row) => (row.queue_slot_at as Date).toISOString().replace(".000Z", "Z"));

  it("equals what the job makes for the same clock, and the listing itself writes nothing", async () => {
    const world = await plant();
    const preview = await listed();
    expect(preview.next_picks).toHaveLength(1);
    expect(preview.next_picks[0]?.item_id).toBe(world.item);
    expect(await madeAt()).toEqual([]);
    await fillPools({
      pool: fx.db.pool("worker"),
      logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
      limits: { windows: {}, margins: {} },
      now: () => new Date(),
    });
    expect(await madeAt()).toEqual([preview.next_picks[0]?.slot]);
    expect((await listed()).next_picks).toEqual([]);
  });
});

describe("what a write leaves in the audit log", () => {
  it("each write adds one row naming the member and the pool or item, and a refused write adds none", async () => {
    const world = await plant();
    await routeNamed("update pool").call(user("editor"), world, ws);
    await routeNamed("remove item").call(user("editor"), world, ws);
    await routeNamed("delete pool").call(user("viewer"), world, ws);
    await routeNamed("delete pool").call(user("owner"), world, ws);
    const audited = await fx.admin((client) =>
      client.query(
        "SELECT action, resource_kind, resource_id FROM app.audit_logs WHERE action LIKE 'evergreen.%' AND resource_id = ANY ($1::text[]) ORDER BY at, id",
        [[world.pool, world.item]],
      ),
    );
    expect(audited.rows.map((row) => row.action)).toEqual([
      "evergreen.pool_created",
      "evergreen.item_added",
      "evergreen.pool_updated",
      "evergreen.item_removed",
      "evergreen.pool_deleted",
    ]);
  });
});
