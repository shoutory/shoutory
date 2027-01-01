import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { withSystem } from "@shoutory/db/context/system";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ahead } from "../support/ahead.js";
import { leaks } from "../support/canary.js";
import { probeWhileHeld, rowLock } from "../support/lock-probe.js";
import { mintKey, type World } from "../support/public-posts-world.js";
import { refuseSend, sendAgainThenProve } from "../support/stopped-send.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The publish, schedule, unschedule, cancel, edit and delete routes and the post detail reads: who may call each, what a
// foreign id does, the key check, one admission per click, the order of the locks and what a read may show.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
  actionWindows: { edit: 3600, delete: 3600 },
  editSettings: ["sensitive"],
  capabilities: [...fixtureOAuthManifest.capabilities, "link_card"],
});
let fx: Fixture;
let org: string;
let ws: string;
let other: string;
let channel: string;
let otherChannel: string;
let blindChannel: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
// The author is an Editor; the second Editor wrote nothing.
const SEATS: [string, string][] = [
  ["owner", "owner"],
  ["admin", "admin"],
  ["author", "editor"],
  ["editor", "editor"],
  ["approver", "approver"],
  ["viewer", "viewer"],
];

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest,
        },
        fixture_blind: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest: { ...manifest, id: "fixture_blind", readBackMode: "E", editSettings: undefined },
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "pub-org");
  org = await seedOrganization(fx, founder.id);
  ws = await seedWorkspace(fx, org);
  for (const [name, role] of SEATS) {
    users[name] = await signedUser(fx, `pub-${name}`);
    await addWorkspaceMember(fx, ws, user(name).id, role);
  }
  users.foreign = await signedUser(fx, "pub-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "pub-c1", "fixture_oauth");
  otherChannel = await seedChannel(fx, other, "connected", "pub-other", "fixture_oauth");
  blindChannel = await seedChannel(fx, ws, "connected", "pub-blind", "fixture_blind");
});
afterAll(() => fx.close());

const base = (workspace: string) => `/api/v1/workspaces/${workspace}/posts`;
const variantOf = (target: string, text = "hello") => ({
  channel_id: target,
  locale: null,
  post_type: "text",
  text,
  parts: [],
  settings: {},
  media: [],
});
let keyNo = 0;
const key = () => `pub-key-${++keyNo}`;
const send = async (
  who: User,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fx.request(path, {
    method,
    headers: { cookie: who.cookie, ...(await versionRead(fx, path)), ...headers },
    ...(body === undefined ? {} : { body }),
  });
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;

type Stage = "draft" | "scheduled" | "published" | "in_flight";
interface Planted {
  post: string;
  version: string;
  variant: string;
  workspace: string;
  channel: string;
  op?: string;
}
type Admin = Parameters<Parameters<Fixture["admin"]>[0]>[0];

async function plantOperation(
  client: Admin,
  p: Planted,
  state: string,
  effect: string,
  kind = "publish",
  part = 0,
) {
  const frozen = (
    await client.query("SELECT frozen_version_id AS id FROM app.post_variants WHERE id = $1", [p.variant])
  ).rows[0].id as string;
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  const made = await client.query(
    `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
       last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
       frozen_snapshot_hash, requested_by, lease_seconds, fencing_token, part_index)
     VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', $4, $5, $6, 'S', now() - interval '2 minutes',
       now() - interval '1 minute', now() + interval '2 hours', $7, $8, decode(repeat('ab', 32), 'hex'),
       (SELECT author_id FROM app.posts WHERE id = $9), 60, 1, $10)
     RETURNING id`,
    [p.workspace, p.variant, p.channel, kind, state, effect, `pub-${randomUUID()}`, frozen, p.post, part],
  );
  await client.query("COMMIT");
  return made.rows[0].id as string;
}

// The post is made through the route, so its draft is one the manifest accepts; the later stages are planted around it.
async function plant(
  stage: Stage,
  o: { workspace?: string; channel?: string; author?: User; ageSeconds?: number; variant?: object } = {},
) {
  const home = o.workspace ?? ws;
  const target = o.channel ?? channel;
  const who = o.author ?? (home === ws ? user("author") : user("foreign"));
  const made = await send(who, "POST", base(home), {
    draft: { variants: [o.variant ?? variantOf(target)] },
  });
  const created = await dataOf(made);
  const p: Planted = {
    post: created.id as string,
    version: created.version_id as string,
    variant: "",
    workspace: home,
    channel: target,
  };
  await fx.admin(async (client) => {
    p.variant = (
      await client.query("SELECT id FROM app.post_variants WHERE post_id = $1", [p.post])
    ).rows[0].id;
    if (stage === "draft") return;
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const settled = stage === "published";
    await client.query(
      `UPDATE app.post_variants SET schedule_state = $2, frozen_version_id = $3,
         local_due = '2099-01-05 09:00', due_tz = 'UTC', due_at = $4::timestamptz,
         external_id = CASE WHEN $5 THEN 'remote-1' END, presence = 'present',
         published_at = CASE WHEN $5 THEN now() - make_interval(secs => $6::float8) END
       WHERE id = $1`,
      [
        p.variant,
        { scheduled: "scheduled", published: "settled", in_flight: "in_progress" }[stage],
        p.version,
        settled || stage === "in_flight" ? new Date(Date.now() - 600_000) : new Date("2099-01-05T09:00:00Z"),
        settled,
        o.ageSeconds ?? 300,
      ],
    );
    await client.query("UPDATE app.posts SET status = $2 WHERE id = $1", [
      p.post,
      settled ? "published" : "scheduled",
    ]);
    await client.query("COMMIT");
    if (stage === "published") await plantOperation(client, p, "published", "confirmed");
    if (stage === "in_flight") p.op = await plantOperation(client, p, "dispatching", "possible");
  });
  return p;
}

const stateOf = async (p: Planted) =>
  fx.admin(async (client) => {
    const rows = async (sql: string) => (await client.query(sql, [p.post])).rows;
    return {
      variants: await rows(
        "SELECT schedule_state, presence, due_at, frozen_version_id FROM app.post_variants WHERE post_id = $1 ORDER BY id",
      ),
      operations: await rows(
        `SELECT o.kind, o.state FROM app.operations o JOIN app.post_variants v ON v.id = o.variant_id
         WHERE v.post_id = $1 ORDER BY o.created_at, o.id`,
      ),
      versions: await rows(
        "SELECT version_no, kind FROM app.post_versions WHERE post_id = $1 ORDER BY version_no",
      ),
      post: await rows("SELECT status, deleted_at FROM app.posts WHERE id = $1"),
    };
  });
const publishNowOf = (p: Planted) =>
  fx.admin(
    async (client) =>
      (await client.query("SELECT publish_now FROM app.post_variants WHERE id = $1", [p.variant])).rows[0]
        .publish_now as boolean,
  );
// What the worker does once a publish now's Undo has ended: publish now only marks the target due and holds it from
// admission for that long, which is taken here as passed, and admission makes its operation.
const admit = async () => {
  await fx.admin((client) =>
    client.query("UPDATE app.post_variants SET admit_skip_until = NULL WHERE publish_now"),
  );
  return withSystem(fx.db.pool("worker"), "ledger", (tx) =>
    tx.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [
      JSON.stringify({
        fixture_oauth: { margin_seconds: 300, lease_seconds: { publish: 60, delete: 60, edit: 60 } },
      }),
    ]),
  );
};
const operationsOf = async (p: Planted, kind: string) =>
  (await stateOf(p)).operations.filter((row) => row.kind === kind);

interface Route {
  name: string;
  method: string;
  stage: Stage;
  path: (p: Planted) => string;
  body?: (p: Planted) => unknown;
  headers?: (p: Planted) => Record<string, string>;
  /** True when the route's own effect is stored. */
  effect: (p: Planted) => Promise<boolean>;
  /** The status of a call that works; a delete of a published post is accepted, not done. */
  ok?: number;
}
const okOf = (route: Route): number => route.ok ?? 200;
const ifMatch = (p: Planted) => ({ "if-match": `"${p.version}"` });
const ROUTES: Route[] = [
  {
    name: "schedule",
    method: "POST",
    stage: "draft",
    path: (p) => `${base(p.workspace)}/${p.post}/schedule`,
    body: () => ({ local_due: "2099-01-05T09:00" }),
    headers: ifMatch,
    effect: async (p) => (await stateOf(p)).variants[0]?.schedule_state === "scheduled",
  },
  {
    name: "unschedule",
    method: "POST",
    stage: "scheduled",
    path: (p) => `${base(p.workspace)}/${p.post}/unschedule`,
    body: () => ({}),
    effect: async (p) => (await stateOf(p)).variants[0]?.schedule_state === "draft",
  },
  {
    name: "publish now",
    method: "POST",
    stage: "draft",
    path: (p) => `${base(p.workspace)}/${p.post}/publish`,
    body: () => ({}),
    headers: ifMatch,
    effect: async (p) => {
      const [row] = (await stateOf(p)).variants;
      return row?.schedule_state === "scheduled" && (await publishNowOf(p)) === true;
    },
  },
  {
    name: "edit",
    method: "POST",
    stage: "published",
    path: (p) => `${base(p.workspace)}/${p.post}/edit`,
    body: (p) => ({ draft: { variants: [variantOf(p.channel, "edited")] } }),
    headers: ifMatch,
    effect: async (p) => (await operationsOf(p, "edit")).length === 1,
  },
  {
    name: "delete",
    method: "DELETE",
    stage: "published",
    path: (p) => `${base(p.workspace)}/${p.post}`,
    headers: ifMatch,
    effect: async (p) => (await operationsOf(p, "delete")).length === 1,
    ok: 202,
  },
];
const routeNamed = (name: string): Route => {
  const found = ROUTES.find((route) => route.name === name);
  if (!found) throw new Error(`no route ${name}`);
  return found;
};
const call = (who: User, route: Route, p: Planted, headers: Record<string, string> = {}) =>
  send(who, route.method, route.path(p), route.body?.(p), {
    "idempotency-key": key(),
    ...route.headers?.(p),
    ...headers,
  });

// [seat, status]: the five routes take posts.edit, so an Editor who did not write the post may use them.
const EDIT_ROLES: [string, number][] = [
  ["viewer", 403],
  ["approver", 403],
  ["editor", 200],
  ["author", 200],
  ["admin", 200],
  ["owner", 200],
];
describe("who may call the write routes (posts.edit)", () => {
  it.each(ROUTES.flatMap((route) => EDIT_ROLES.map(([seat, status]) => [route.name, seat, status] as const)))(
    "%s: %s answers %i",
    async (name, seat, status) => {
      const route = routeNamed(name);
      const p = await plant(route.stage);
      const before = await stateOf(p);
      const answered = await call(user(seat), route, p);
      expect(answered.status).toBe(status === 200 ? okOf(route) : status);
      if (status === 200) {
        expect(await route.effect(p)).toBe(true);
        return;
      }
      expect((await errorOf(answered))?.code).toBe("forbidden");
      expect(await stateOf(p)).toEqual(before);
      // The route exists and the target was valid: the Owner uses it, so the refusal was the role's.
      expect((await call(user("owner"), route, p)).status).toBe(okOf(route));
    },
  );
});

const releasePath = (p: Planted, workspace = p.workspace) => `${base(workspace)}/${p.post}/release`;
async function heldByClient(): Promise<Planted> {
  const p = await plant("scheduled");
  await fx.admin(async (client) => {
    await client.query("UPDATE app.post_variants SET held_at = now(), held_by_contact = $2 WHERE id = $1", [
      p.variant,
      randomUUID(),
    ]);
  });
  return p;
}
const isHeld = async (p: Planted) =>
  (
    await fx.admin((client) =>
      client.query("SELECT held_at IS NOT NULL AS held FROM app.post_variants WHERE id = $1", [p.variant]),
    )
  ).rows[0]?.held as boolean;
const release = (who: User, path: string, headers: Record<string, string> = {}) =>
  send(who, "POST", path, {}, { "idempotency-key": key(), ...headers });
// The route exists and the post can be released, so the refusal before it was the caller's.
async function releasedByOwner(p: Planted): Promise<void> {
  expect((await release(user("owner"), releasePath(p))).status).toBe(200);
  expect(await isHeld(p)).toBe(false);
}
describe("what the post page says of a post a client put on hold", () => {
  it.each<[string, string[]]>([
    ["owner", ["release", "schedule"]],
    ["viewer", []],
  ])("gives the %s the reason and these ways forward", async (seat, offered) => {
    const p = await heldByClient();
    const targets = (await dataOf(await send(user(seat), "GET", `${base(ws)}/${p.post}`))).targets as {
      hold_reason: string | null;
      actions: string[];
    }[];
    const actions = targets[0]?.actions ?? [];
    expect(targets[0]?.hold_reason).toBe("held_client");
    expect(actions.filter((one) => ["release", "schedule", "publish_now"].includes(one))).toEqual(offered);
  });

  it("offers an API key no release, which only a person may make", async () => {
    const p = await heldByClient();
    const answer = await fx.request(`${base(ws)}/${p.post}`, {
      headers: { authorization: `Bearer ${await keyFor()}` },
      keyless: true,
    });
    const targets = (await dataOf(answer)).targets as { hold_reason: string; actions: string[] }[];
    expect([targets[0]?.hold_reason, targets[0]?.actions.includes("release")]).toEqual([
      "held_client",
      false,
    ]);
  });
});

// A custom role with nothing but posts.view.
async function reader(): Promise<User> {
  const made = await send(user("owner"), "POST", `/api/v1/workspaces/${ws}/roles`, {
    name: `Reader ${randomUUID().slice(0, 8)}`,
    permissions: ["posts.view"],
  });
  const role = (await dataOf(made)).id as string;
  const who = await signedUser(fx, "pub-reader");
  await fx.admin((client) =>
    client.query("INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)", [
      ws,
      who.id,
      role,
    ]),
  );
  return who;
}

describe("the audit row of a hold that a schedule lifts", () => {
  it("carries the request id and the address digest, as the release's own row does", async () => {
    const p = await heldByClient();
    const answered = await send(
      user("editor"),
      "POST",
      `${base(p.workspace)}/${p.post}/schedule`,
      { local_due: "2099-01-05T09:00", confirm_hold_release: true },
      { "idempotency-key": key() },
    );
    expect(answered.status).toBe(200);
    expect(await isHeld(p)).toBe(false);
    const { rows } = await fx.admin((client) =>
      client.query(
        "SELECT request_id, ip_hmac, metadata FROM app.audit_logs WHERE action = 'post.released' AND resource_id = $1",
        [p.post],
      ),
    );
    expect(rows).toEqual([
      {
        request_id: answered.headers.get("x-request-id"),
        ip_hmac: expect.any(Buffer),
        metadata: { variants: [p.variant] },
      },
    ]);
  });
});

describe("who may release a post a client put on hold", () => {
  it.each<[string, () => Promise<User>]>([
    ["a Viewer", async () => user("viewer")],
    ["an Approver", async () => user("approver")],
    ["a custom role without posts.edit", reader],
  ])("%s is refused", async (_title, who) => {
    const p = await heldByClient();
    const answer = await release(await who(), releasePath(p));
    expect(answer.status).toBe(403);
    expect(await isHeld(p)).toBe(true);
    await releasedByOwner(p);
  });

  it("an API key is refused", async () => {
    const p = await heldByClient();
    const token = await keyFor();
    const answer = await release({ id: "", cookie: "" }, releasePath(p), {
      authorization: `Bearer ${token}`,
    });
    expect([401, 403]).toContain(answer.status);
    expect(await isHeld(p)).toBe(true);
    await releasedByOwner(p);
  });

  it("the post is not found through another workspace, or by its owner", async () => {
    const p = await heldByClient();
    const through = await release(user("foreign"), releasePath(p, other));
    const outsider = await release(user("foreign"), releasePath(p));
    expect([through.status, outsider.status]).toEqual([404, 404]);
    expect(await isHeld(p)).toBe(true);
    await releasedByOwner(p);
  });
});

describe("who may cancel an operation", () => {
  const CANCEL: [string, number][] = [
    ["viewer", 403],
    ["approver", 403],
    ["editor", 404],
    ["author", 200],
    ["admin", 200],
    ["owner", 200],
  ];
  it.each(CANCEL)("%s answers %i (Owner, Admin or the post author may)", async (seat, status) => {
    const p = await plant("scheduled");
    const op = await fx.admin((client) => plantOperation(client, p, "pending", "none"));
    const answered = await send(
      user(seat),
      "POST",
      `/api/v1/workspaces/${ws}/operations/${op}/cancel`,
      {},
      {
        "idempotency-key": key(),
      },
    );
    expect(answered.status).toBe(status);
    expect((await operationsOf(p, "publish"))[0]?.state).toBe(status === 200 ? "cancelled" : "pending");
    if (status !== 200) {
      // The route exists and the operation was valid: the Owner cancels the same one, so the refusal was the role's.
      const owner = await send(
        user("owner"),
        "POST",
        `/api/v1/workspaces/${ws}/operations/${op}/cancel`,
        {},
        {
          "idempotency-key": key(),
        },
      );
      expect(owner.status).toBe(200);
    }
  });
});

describe("the post detail shows evidence and attempts by role", () => {
  // [seat, evidence line (posts.edit), attempts line (publish.resolve: Owner and Admin)]
  const READS: [string, boolean, boolean][] = [
    ["viewer", false, false],
    ["approver", false, false],
    ["editor", true, false],
    ["author", true, false],
    ["admin", true, true],
    ["owner", true, true],
  ];
  it.each(READS)(
    "%s sees evidence: %s, attempts: %s, and every setting",
    async (seat, evidence, attempts) => {
      const p = await plant("in_flight");
      await fx.admin((client) =>
        client.query(
          `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect, http_status,
           error_class) VALUES ($1, $2, 1, 'commit', 1, 'possible', 502, 'provider_error')`,
          [ws, p.op],
        ),
      );
      const answered = await send(user(seat), "GET", `${base(ws)}/${p.post}`);
      expect(answered.status).toBe(200);
      const targets = (await dataOf(answered)).targets as Record<string, unknown>[];
      expect(targets).toHaveLength(1);
      const [target] = targets;
      expect(target?.variant_id).toBe(p.variant);
      expect(target?.schedule_state).toBe("in_progress");
      expect(target?.settings).toEqual({});
      expect("evidence" in (target ?? {})).toBe(evidence);
      expect("attempts" in (target ?? {})).toBe(attempts);
    },
  );
});

// The routes a key may call are the same routes the web calls, so the tables above run once more under a bearer key
// minted for an Owner: the status, the answer's fields, the effect and the 404 for a foreign id match the session's.
const PUBLIC_ROUTES = ["schedule", "unschedule", "publish now", "delete"];
const callWithKey = async (route: Route, p: Planted, token: string) =>
  fx.request(route.path(p), {
    method: route.method,
    headers: { authorization: `Bearer ${token}`, "idempotency-key": key(), ...route.headers?.(p) },
    keyless: true,
    ...(route.body ? { body: route.body(p) } : {}),
  });
const keyFor = async () =>
  (
    await mintKey({ fx, org, ws, owner: user("owner") } as World, [
      "posts:read",
      "drafts:create",
      "posts:create",
      "posts:schedule",
      "posts:delete",
    ])
  ).key;

describe("a session and a key on the same route", () => {
  // The row is written when the call's transaction commits, so each caller must be able to read the post then.
  it("schedule: both leave one post.scheduled", async () => {
    const route = routeNamed("schedule");
    const [bySession, byKey] = [await plant(route.stage), await plant(route.stage)];
    await call(user("owner"), route, bySession);
    await callWithKey(route, byKey, await keyFor());
    for (const p of [bySession, byKey])
      expect(
        await rowsOf(
          "SELECT 1 FROM app.outbox WHERE type = 'post.scheduled' AND payload ->> 'post_id' = $1",
          [p.post],
        ),
      ).toHaveLength(1);
  });

  it.each(PUBLIC_ROUTES)(
    "%s: both get the same status and the same answer fields, and both leave the effect",
    async (name) => {
      const route = routeNamed(name);
      const token = await keyFor();
      const [bySession, byKey] = [await plant(route.stage), await plant(route.stage)];
      const sessionAnswer = await call(user("owner"), route, bySession);
      const keyAnswer = await callWithKey(route, byKey, token);
      expect([keyAnswer.status, Object.keys(await dataOf(keyAnswer)).sort()]).toEqual([
        sessionAnswer.status,
        Object.keys(await dataOf(sessionAnswer)).sort(),
      ]);
      expect(keyAnswer.status).toBe(okOf(route));
      expect([await route.effect(bySession), await route.effect(byKey)]).toEqual([true, true]);
    },
  );

  it.each(PUBLIC_ROUTES)(
    "%s: a foreign post id answers the same 404 to both and changes nothing",
    async (name) => {
      const route = routeNamed(name);
      const token = await keyFor();
      const foreign = await plant(route.stage, { workspace: other, channel: otherChannel });
      const before = await stateOf(foreign);
      const through = { ...foreign, workspace: ws };
      const bySession = await call(user("owner"), route, through);
      const byKey = await callWithKey(route, through, token);
      expect([byKey.status, (await errorOf(byKey))?.code]).toEqual([
        bySession.status,
        (await errorOf(bySession))?.code,
      ]);
      expect(byKey.status).toBe(404);
      expect(await stateOf(foreign)).toEqual(before);
    },
  );
});

describe("a foreign post, variant or operation id", () => {
  it.each(ROUTES)(
    "$name: answers 404 like a missing id, and nothing changes in either workspace",
    async (route) => {
      const foreign = await plant(route.stage, { workspace: other, channel: otherChannel });
      const mine = await plant(route.stage);
      const [foreignBefore, mineBefore] = [await stateOf(foreign), await stateOf(mine)];
      const missing = await call(user("admin"), route, { ...mine, post: randomUUID() });
      const through = await call(user("admin"), route, { ...foreign, workspace: ws });
      const reverse = await call(user("foreign"), route, { ...mine, workspace: other });
      const shape = async (answered: Response) => [answered.status, (await errorOf(answered))?.code];
      const gone = await shape(missing);
      expect([await shape(through), await shape(reverse)]).toEqual([gone, gone]);
      expect(gone[0]).toBe(404);
      expect(await stateOf(foreign)).toEqual(foreignBefore);
      expect(await stateOf(mine)).toEqual(mineBefore);
      // The route exists: the same call on a post of its own workspace is not a 404.
      expect((await call(user("admin"), route, mine)).status).toBe(okOf(route));
    },
  );
});

describe("a foreign variant or operation id", () => {
  it("a variant of another post named in variant_ids is refused and changes nothing", async () => {
    const [mine, theirs] = [await plant("draft"), await plant("draft")];
    const before = await stateOf(theirs);
    const answered = await send(
      user("admin"),
      "POST",
      `${base(ws)}/${mine.post}/schedule`,
      { local_due: "2099-01-05T09:00", variant_ids: [theirs.variant] },
      { "idempotency-key": key() },
    );
    expect(answered.status).toBe(404);
    expect(await stateOf(theirs)).toEqual(before);
    expect((await stateOf(mine)).variants[0]?.schedule_state).toBe("draft");
    const own = await send(
      user("admin"),
      "POST",
      `${base(ws)}/${mine.post}/schedule`,
      { local_due: "2099-01-05T09:00", variant_ids: [mine.variant] },
      { "idempotency-key": key() },
    );
    expect(own.status).toBe(200);
  });

  it("an operation of another workspace cannot be cancelled through this one", async () => {
    const foreign = await plant("scheduled", { workspace: other, channel: otherChannel });
    const op = await fx.admin((client) => plantOperation(client, foreign, "pending", "none"));
    const answered = await send(
      user("admin"),
      "POST",
      `/api/v1/workspaces/${ws}/operations/${op}/cancel`,
      {},
      {
        "idempotency-key": key(),
      },
    );
    expect(answered.status).toBe(404);
    expect((await operationsOf(foreign, "publish"))[0]?.state).toBe("pending");
    const home = await send(
      user("foreign"),
      "POST",
      `/api/v1/workspaces/${other}/operations/${op}/cancel`,
      {},
      {
        "idempotency-key": key(),
      },
    );
    expect(home.status).toBe(200);
  });
});

const REQUIRED = "idempotency_key_required";
const INVALID = "idempotency_key_invalid";
const BAD_KEYS: [string, Record<string, string>, string][] = [
  ["a missing key", {}, REQUIRED],
  ["an empty key", { "idempotency-key": "" }, REQUIRED],
  ["a key of 256 characters", { "idempotency-key": "k".repeat(256) }, "idempotency_key_too_long"],
  ["a key with a character beyond ASCII", { "idempotency-key": "café" }, INVALID],
  ["a key with a control character", { "idempotency-key": "a\u007fb" }, INVALID],
  ["a key of spaces only", { "idempotency-key": "   " }, REQUIRED],
  ["a key with a space inside", { "idempotency-key": "two words" }, INVALID],
];

describe("the Idempotency-Key check", () => {
  const withoutKey = (route: Route, p: Planted, headers: Record<string, string>) =>
    send(user("owner"), route.method, route.path(p), route.body?.(p), { ...route.headers?.(p), ...headers });

  const CASES = ROUTES.flatMap((route) =>
    BAD_KEYS.map(([name, headers, reason]) => [route.name, name, reason, headers] as const),
  );
  it.each(CASES)(
    "%s: %s is 400 validation_failed %s and changes nothing",
    async (routeName, _name, reason, headers) => {
      const route = routeNamed(routeName);
      const p = await plant(route.stage);
      const before = await stateOf(p);
      const refused = await withoutKey(route, p, headers);
      const error = await errorOf(refused);
      expect([refused.status, error?.code, error?.details?.reason]).toEqual([
        400,
        "validation_failed",
        reason,
      ]);
      expect(await stateOf(p)).toEqual(before);
    },
  );

  it("cancel refuses a missing key too", async () => {
    const p = await plant("scheduled");
    const op = await fx.admin((client) => plantOperation(client, p, "pending", "none"));
    const refused = await send(user("owner"), "POST", `/api/v1/workspaces/${ws}/operations/${op}/cancel`, {});
    expect([refused.status, (await errorOf(refused))?.details?.reason]).toEqual([
      400,
      "idempotency_key_required",
    ]);
  });

  it.each(ROUTES)("$name: a key of 255 printable characters is accepted", async (route) => {
    const p = await plant(route.stage);
    // Kept answers are per key, so each route's long key differs in its first characters.
    const long = `${route.name.replaceAll(/\W/g, "_")}-`.padEnd(255, "k");
    const answered = await call(user("owner"), route, p, { "idempotency-key": long });
    expect(answered.status).toBe(okOf(route));
  });

  it("delete also needs If-Match: a key without it is 428", async () => {
    const p = await plant("published");
    const refused = await send(user("owner"), "DELETE", `${base(ws)}/${p.post}`, undefined, {
      "idempotency-key": key(),
    });
    expect([refused.status, (await errorOf(refused))?.code]).toEqual([428, "precondition_required"]);
    expect((await operationsOf(p, "delete")).length).toBe(0);
  });
});

describe("a delete after the send was made ready and before anyone took it", () => {
  it("cancels the send and removes the post", async () => {
    const p = await plant("scheduled");
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.post_variants SET due_at = now() + interval '1 minute' WHERE id = $1", [
        p.variant,
      ]);
      await client.query("COMMIT");
    });
    await admit();
    expect((await operationsOf(p, "publish")).map((op) => op.state)).toEqual(["pending"]);
    const answered = await send(user("owner"), "DELETE", `${base(ws)}/${p.post}`, undefined, {
      "idempotency-key": key(),
      ...ifMatch(p),
    });
    expect(answered.status).toBe(204);
    expect((await operationsOf(p, "publish")).map((op) => op.state)).toEqual(["cancelled"]);
  });
});

describe("one click admits one operation", () => {
  const twice = async (route: Route, p: Planted, who = user("owner")) =>
    Promise.all([call(who, route, p), call(who, route, p)]);

  it.each(ROUTES.filter((route) => ["publish now", "edit", "delete"].includes(route.name)))(
    "two $name clicks give one operation, and no answer is a server error",
    async (route) => {
      const p = await plant(route.stage);
      const answers = await twice(route, p);
      expect(answers.some((answered) => answered.status === okOf(route))).toBe(true);
      expect(answers.every((answered) => answered.status < 500)).toBe(true);
      const kind = route.name === "publish now" ? "publish" : route.name;
      if (kind === "publish") {
        await admit();
        await admit();
      }
      expect((await operationsOf(p, kind)).length).toBe(1);
    },
  );
});

describe("two writers on one target", () => {
  it("two clicks with the same key give one operation too", async () => {
    const p = await plant("draft");
    const route = ROUTES.find((r) => r.name === "publish now") as Route;
    const same = { "idempotency-key": "pub-same-key" };
    const answers = await Promise.all([
      call(user("owner"), route, p, same),
      call(user("admin"), route, p, same),
    ]);
    expect(answers.every((answered) => answered.status < 500)).toBe(true);
    await admit();
    expect((await operationsOf(p, "publish")).length).toBe(1);
  });

  it("a schedule and a publish now racing for one target leave at most one operation in flight", async () => {
    const p = await plant("draft");
    const [schedule, publish] = ROUTES.filter((r) => ["schedule", "publish now"].includes(r.name)) as [
      Route,
      Route,
    ];
    const answers = await Promise.all([call(user("owner"), schedule, p), call(user("admin"), publish, p)]);
    expect(answers.every((answered) => answered.status < 500)).toBe(true);
    expect(answers.some((answered) => answered.status === 200)).toBe(true);
    const live = (await stateOf(p)).operations.filter((row) =>
      ["pending", "claimed", "dispatching"].includes(String(row.state)),
    );
    expect(live.length).toBeLessThanOrEqual(1);
  });

  it("publish now sets the claim priority of its operation and queues it on the provider's own queue", async () => {
    const p = await plant("draft");
    const route = ROUTES.find((r) => r.name === "publish now") as Route;
    expect((await call(user("owner"), route, p)).status).toBe(200);
    expect((await operationsOf(p, "publish")).length).toBe(0);
    await admit();
    const row = await fx.admin(
      async (client) =>
        (
          await client.query(
            "SELECT priority, queue FROM app.operations WHERE variant_id = $1 AND kind = 'publish'",
            [p.variant],
          )
        ).rows[0],
    );
    expect(row).toEqual({ priority: true, queue: "publish.fixture_oauth" });
    expect(await publishNowOf(p)).toBe(false);
  });
});

describe("Undo after publish now", () => {
  it("unschedule leaves no operation and clears publish_now", async () => {
    const p = await plant("draft");
    const publish = routeNamed("publish now");
    const undo = routeNamed("unschedule");
    expect((await call(user("owner"), publish, p)).status).toBe(200);
    const flagged = await fx.admin(
      async (client) =>
        (await client.query("SELECT publish_now FROM app.post_variants WHERE id = $1", [p.variant])).rows[0]
          .publish_now,
    );
    expect(flagged).toBe(true);
    expect((await call(user("owner"), undo, p)).status).toBe(200);
    const after = await stateOf(p);
    expect(after.operations).toEqual([]);
    expect(after.variants[0]?.schedule_state).toBe("draft");
    const cleared = await fx.admin(
      async (client) =>
        (await client.query("SELECT publish_now FROM app.post_variants WHERE id = $1", [p.variant])).rows[0]
          .publish_now,
    );
    expect(cleared).toBe(false);
  });
});

describe("lock order: the post is locked before the variant, the channel or the operation", () => {
  // The writer waits on a held post row; while it waits it holds no row of a later rank.
  it.each(ROUTES.filter((route) => ["schedule", "edit", "delete"].includes(route.name)))(
    "$name takes the post row first",
    async (route) => {
      const p = await plant(route.stage);
      const outcome = await probeWhileHeld(
        fx.admin,
        rowLock("posts", p.post),
        () => call(user("owner"), route, p),
        [rowLock("post_variants", p.variant), rowLock("channels", p.channel)],
      );
      expect(outcome.free).toEqual([true, true]);
      expect(outcome.response.status).toBe(okOf(route));
    },
  );
});

describe("the post detail never shows a provider's words or a token", () => {
  const CANARIES = ["canary-provider-body-1", "canary-access-token-1"];

  it("the five forms of the planted error body and token are absent from the detail, for every role", async () => {
    const p = await plant("in_flight");
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect,
           http_status, error_class, provider_code, response_excerpt)
         VALUES ($1, $2, 1, 'commit', 1, 'possible', 502, 'provider_error', $3, $4)`,
        [ws, p.op, CANARIES[1], `{"error":"${CANARIES[0]}"}`],
      ),
    );
    for (const [seat] of SEATS) {
      const answered = await send(user(seat), "GET", `${base(ws)}/${p.post}`);
      expect(answered.status).toBe(200);
      const text = await answered.text();
      expect(text).toContain(p.variant);
      expect(text).toContain("targets");
      expect(leaks(text, CANARIES)).toEqual([]);
    }
  });
});

const rowsOf = (sql: string, params: unknown[]) =>
  fx.admin(async (client) => (await client.query(sql, params)).rows);

describe("refusals of an edit and a delete", () => {
  it.each(["edit", "delete"])(
    "%s while an operation is in flight answers 409 post_in_flight",
    async (name) => {
      const route = routeNamed(name);
      const p = await plant("in_flight");
      const before = await stateOf(p);
      const answered = await call(user("owner"), route, p);
      const error = await errorOf(answered);
      expect([answered.status, error?.code, error?.details?.reason]).toEqual([
        409,
        "conflict",
        "post_in_flight",
      ]);
      expect(error?.details?.actions).toEqual(["duplicate"]);
      expect(await stateOf(p)).toEqual(before);
    },
  );

  it.each([
    ["edit", "edit_window_closed"],
    ["delete", "delete_window_closed"],
  ])("%s after the provider's window answers 409 %s and changes nothing", async (name, reason) => {
    const p = await plant("published", { ageSeconds: 7200 });
    const before = await stateOf(p);
    const answered = await call(user("owner"), routeNamed(name), p);
    const error = await errorOf(answered);
    expect([answered.status, error?.code, error?.details?.reason]).toEqual([409, "conflict", reason]);
    expect(await stateOf(p)).toEqual(before);
  });

  it("an edit of a post whose removal was reported answers 409 not_published and changes nothing", async () => {
    const p = await plant("published");
    await fx.admin((client) =>
      client.query("UPDATE app.post_variants SET presence = 'removal_reported' WHERE id = $1", [p.variant]),
    );
    const before = await stateOf(p);
    const answered = await call(user("owner"), routeNamed("edit"), p);
    const error = await errorOf(answered);
    expect([answered.status, error?.code, error?.details?.reason]).toEqual([
      409,
      "conflict",
      "not_published",
    ]);
    expect(await stateOf(p)).toEqual(before);
  });
});

describe("an edit of a published post", () => {
  it("an edit writes the new version, the new text and one edit operation of the requester", async () => {
    const p = await plant("published");
    const answered = await call(user("author"), routeNamed("edit"), p);
    expect(answered.status).toBe(200);
    const version = (await dataOf(answered)).version_id as string;
    expect(version).not.toBe(p.version);
    const [post] = await rowsOf("SELECT current_version_id FROM app.posts WHERE id = $1", [p.post]);
    expect(post.current_version_id).toBe(version);
    const [variant] = await rowsOf('SELECT "text" FROM app.post_variants WHERE id = $1', [p.variant]);
    expect(variant.text).toBe("edited");
    const ops = await rowsOf(
      `SELECT o.state, o.queue, o.lease_seconds, o.frozen_version_id, o.requested_by, o.priority
         FROM app.operations o WHERE o.variant_id = $1 AND o.kind = 'edit'`,
      [p.variant],
    );
    expect(ops).toEqual([
      {
        state: "pending",
        queue: "publish.fixture_oauth",
        lease_seconds: 120,
        frozen_version_id: version,
        requested_by: user("author").id,
        priority: false,
      },
    ]);
    const events = await rowsOf(
      `SELECT 1 FROM app.outbox WHERE workspace_id = $1 AND type = 'operation.admitted'
         AND payload ->> 'operation_id' IN (SELECT id::text FROM app.operations WHERE variant_id = $2 AND kind = 'edit')`,
      [ws, p.variant],
    );
    expect(events).toHaveLength(1);
  });

  it("an edit that changes nothing is refused and writes no version", async () => {
    const p = await plant("published");
    const answered = await send(
      user("owner"),
      "POST",
      routeNamed("edit").path(p),
      { draft: { variants: [variantOf(p.channel, "hello")] } },
      { "idempotency-key": key(), ...ifMatch(p) },
    );
    expect(answered.status).toBe(422);
    expect((await stateOf(p)).versions).toHaveLength(1);
  });

  it("an edit with a stale If-Match answers 412 and changes nothing", async () => {
    const p = await plant("published");
    expect((await call(user("owner"), routeNamed("edit"), p)).status).toBe(200);
    const stale = await call(user("owner"), routeNamed("edit"), p);
    expect(stale.status).toBe(412);
    expect((await operationsOf(p, "edit")).length).toBe(1);
  });
});

// An edit sends the network the first part's text and settings, so anything else would be kept here and never there.
const editOf = async (p: Planted, change: object) =>
  send(
    user("owner"),
    "POST",
    routeNamed("edit").path(p),
    { draft: { variants: [{ ...variantOf(p.channel, "edited"), ...change }] } },
    { "idempotency-key": key(), ...ifMatch(p) },
  );
const refusedWith = async (p: Planted, change: object, fields: string[]) => {
  const answered = await editOf(p, change);
  const error = await errorOf(answered);
  expect([answered.status, error?.code, error?.details]).toEqual([
    409,
    "conflict",
    { reason: "not_editable_after_publish", fields, actions: ["duplicate"] },
  ]);
  expect((await stateOf(p)).versions).toHaveLength(1);
  expect(await operationsOf(p, "edit")).toEqual([]);
};
const pictures = async (count: number) => ({
  post_type: "image",
  media: await Promise.all(Array.from({ length: count }, pictureRef)),
});

describe("an edit that changes what the network's edit does not send", () => {
  const reply = { kind: "thread_reply", text: "more" };

  it.each<[string, () => Promise<object>, () => Promise<object>, string[]]>([
    ["a new part", async () => ({}), async () => ({ parts: [reply] }), ["parts"]],
    [
      "a new first comment",
      async () => ({}),
      async () => ({ parts: [{ ...reply, kind: "first_comment" }] }),
      ["parts"],
    ],
    ["a removed part", async () => ({ parts: [reply] }), async () => ({ parts: [] }), ["parts"]],
    ["a new picture and its type", async () => ({}), () => pictures(1), ["media", "post_type"]],
    ["a removed picture and its type", () => pictures(1), async () => ({}), ["media", "post_type"]],
    [
      "a link card",
      async () => ({}),
      async () => ({ card: { uri: "https://example.com/a", title: "A", description: "" } }),
      ["card"],
    ],
    [
      "a setting the network's edit does not take",
      async () => ({}),
      async () => ({ settings: { tag: "y" } }),
      ["settings.tag"],
    ],
  ])("%s is refused, and nothing is written or sent", async (_what, before, change, fields) => {
    const p = await plant("published", { variant: { ...variantOf(channel), ...(await before()) } });
    await refusedWith(p, await change(), fields);
  });

  it("a picture left off one that keeps another is refused", async () => {
    const two = await pictures(2);
    const p = await plant("published", { variant: { ...variantOf(channel), ...two } });
    await refusedWith(p, { ...two, media: two.media.slice(0, 1) }, ["media"]);
  });

  it("a setting goes where the network's edit takes it and is refused where it does not", async () => {
    const taken = await plant("published");
    expect((await editOf(taken, { settings: { sensitive: true } })).status).toBe(200);
    expect(await operationsOf(taken, "edit")).toHaveLength(1);
    const blind = await plant("published", { channel: blindChannel });
    await refusedWith(blind, { settings: { sensitive: true } }, ["settings.sensitive"]);
  });
});
const pictureRef = async () => ({ media_id: await plantPicture(1000), alt_text: null, crop: null });

describe("an edit of a published post that leaves a file's alt text out", () => {
  it("keeps the post's own text although the file's default says something else", async () => {
    const media = await plantPicture(1000);
    const post = (alt?: string) => ({
      ...variantOf(channel, "hello"),
      post_type: "image",
      media: [{ media_id: media, ...(alt === undefined ? {} : { alt_text: alt }), crop: null }],
    });
    const p = await plant("published", { variant: post("Its own words") });
    await rowsOf("UPDATE app.media_assets SET alt_text = 'The default' WHERE id = $1", [media]);
    const answered = await send(
      user("owner"),
      "POST",
      routeNamed("edit").path(p),
      { draft: { variants: [{ ...post(), text: "edited" }] } },
      { "idempotency-key": key(), ...ifMatch(p) },
    );
    expect(answered.status).toBe(200);
    const [stored] = await rowsOf(
      "SELECT snapshot -> 'draft' #>> '{variants,0,media,0,alt_text}' AS alt FROM app.post_versions WHERE id = $1",
      [(await dataOf(answered)).version_id],
    );
    expect(stored).toEqual({ alt: "Its own words" });
  });
});

async function plantPicture(bytes: number): Promise<string> {
  const id = randomUUID();
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, width, height, byte_size, source,
         created_by, state, sha256)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'big.png', 'image/png', 400,
         300, $4, 'upload', $3::uuid, 'ready', sha256(convert_to($1::text, 'UTF8')))`,
      [id, ws, user("owner").id, bytes],
    );
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1::uuid, $2::uuid, 'stripped', 'ws/' || $1::text || '/' || $2::text || '/1/stripped', 'ready',
         sha256(convert_to($2::text, 'UTF8')), $3)`,
      [ws, id, bytes],
    );
  });
  return id;
}

describe("a delete of a published post", () => {
  it("delete takes one operation per published target and marks the target as removal pending", async () => {
    const p = await plant("published");
    const answered = await call(user("owner"), routeNamed("delete"), p);
    expect(answered.status).toBe(202);
    const [row] = await rowsOf(
      `SELECT o.state, o.lease_seconds, o.part_index, o.priority, v.presence
         FROM app.operations o JOIN app.post_variants v ON v.id = o.variant_id
        WHERE o.variant_id = $1 AND o.kind = 'delete'`,
      [p.variant],
    );
    expect(row).toEqual({
      state: "pending",
      lease_seconds: 60,
      part_index: 0,
      priority: false,
      presence: "removal_pending",
    });
  });

  it("delete names its targets: a listed target is deleted and a foreign one is a 404", async () => {
    const [mine, theirs] = [await plant("published"), await plant("published")];
    const route = routeNamed("delete");
    const withBody = (target: Planted): [unknown, Record<string, string>] => {
      const body = { variant_ids: [target.variant] };
      return [
        body,
        { "idempotency-key": key(), "content-length": String(JSON.stringify(body).length), ...ifMatch(mine) },
      ];
    };
    const foreign = await send(user("owner"), "DELETE", route.path(mine), ...withBody(theirs));
    expect(foreign.status).toBe(404);
    expect((await operationsOf(theirs, "delete")).length).toBe(0);
    const own = await send(user("owner"), "DELETE", route.path(mine), ...withBody(mine));
    expect(own.status).toBe(202);
    expect((await operationsOf(mine, "delete")).length).toBe(1);
  });

  it("a thread delete starts with the highest published part", async () => {
    const p = await plant("published");
    await fx.admin((client) => plantOperation(client, p, "published", "confirmed", "publish", 1));
    await fx.admin((client) => plantOperation(client, p, "published", "confirmed", "publish", 2));
    expect((await call(user("owner"), routeNamed("delete"), p)).status).toBe(202);
    const parts = await rowsOf(
      "SELECT part_index FROM app.operations WHERE variant_id = $1 AND kind = 'delete'",
      [p.variant],
    );
    expect(parts).toEqual([{ part_index: 2 }]);
  });
});

describe("the one held-media predicate", () => {
  // [state of the medium, whether the target waits for it]
  const MEDIA: [string, boolean][] = [
    ["ready", false],
    ["processing", true],
    ["rejected", true],
    ["missing", true],
  ];
  it.each(MEDIA)(
    "a %s medium: admission, the detail reason and the predicate agree (held: %s)",
    async (state, held) => {
      const p = await plant("scheduled");
      const asset = randomUUID();
      await fx.admin(async (client) => {
        if (state !== "missing") {
          await client.query(
            `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256)
             VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'held.mp4', 'video/mp4',
               'upload', $3::uuid, $4, decode(md5($1::text) || md5($2::text), 'hex'))`,
            [asset, ws, randomUUID(), state],
          );
        }
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(
          `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{resolved,media}', jsonb_build_object($2::text, 'ab'))
            WHERE id = $1`,
          [p.version, asset],
        );
        await client.query(
          "UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE id = $1",
          [p.variant],
        );
        await client.query("COMMIT");
      });
      const detail = (await dataOf(await send(user("owner"), "GET", `${base(ws)}/${p.post}`)))
        .targets as Record<string, unknown>[];
      const [predicate] = await fx.admin(
        async (client) =>
          (await client.query("SELECT app.media_held($1, $2) AS held", [ws, p.version])).rows as {
            held: boolean;
          }[],
      );
      await admit();
      expect([detail[0]?.hold_reason, predicate?.held, (await operationsOf(p, "publish")).length]).toEqual([
        held ? "held_media" : null,
        held,
        held ? 0 : 1,
      ]);
    },
  );
});

// A draft the route took (a draft may hold what a provider refuses), then changed in place as a stored fact.
async function planted(text: string, target = channel): Promise<Planted> {
  const made = await send(user("author"), "POST", base(ws), {
    draft: { variants: [variantOf(target, text)] },
  });
  const created = await dataOf(made);
  const p: Planted = {
    post: created.id as string,
    version: created.version_id as string,
    variant: "",
    workspace: ws,
    channel: target,
  };
  p.variant = (await rowsOf("SELECT id FROM app.post_variants WHERE post_id = $1", [p.post]))[0]?.id;
  return p;
}
const scheduleVia = (route: string, p: Planted) =>
  send(
    user("owner"),
    "POST",
    `${base(ws)}/${p.post}/${route}`,
    route === "schedule" ? { local_due: "2099-01-05T09:00" } : {},
    { "idempotency-key": key() },
  );

describe("the strict check at schedule and publish now", () => {
  // [case, the text, the issue the answer lists]
  const CASES: [string, string, { variant: number; key: string; reason: string }][] = [
    ["a text over the provider's limit", "x".repeat(501), { variant: 0, key: "text", reason: "too_long" }],
    ["nothing to send", "", { variant: 0, key: "text", reason: "empty" }],
  ];
  it.each(CASES.flatMap((row) => ["schedule", "publish"].map((route) => [route, ...row] as const)))(
    "%s: %s answers 422 variant_invalid with the issue and changes nothing",
    async (route, _name, text, issue) => {
      const p = await planted(text);
      const before = await stateOf(p);
      const answered = await scheduleVia(route, p);
      const error = await errorOf(answered);
      expect([answered.status, error?.code, error?.details?.reason, error?.details?.issues]).toEqual([
        422,
        "unprocessable_content",
        "variant_invalid",
        [issue],
      ]);
      expect(await stateOf(p)).toEqual(before);
    },
  );
});

async function dailyQueue(): Promise<string> {
  const made = await send(
    user("owner"),
    "POST",
    `/api/v1/workspaces/${ws}/queues`,
    {
      name: `bare ${key()}`,
      tz: "Europe/Berlin",
      slots: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, local_time: "09:00" })),
      channel_ids: [channel],
    },
    { "idempotency-key": key() },
  );
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}

describe("a type that needs a file, with none", () => {
  const draft = () => ({ variants: [{ ...variantOf(channel, "a caption"), post_type: "image" }] });

  it("is still saved as a draft, on create and on autosave", async () => {
    const made = await send(user("author"), "POST", base(ws), { draft: draft() });
    const created = await dataOf(made);
    const saved = await send(
      user("author"),
      "PATCH",
      `${base(ws)}/${created.id}`,
      { draft: draft() },
      { "if-match": `"${created.version_id}"` },
    );
    expect([made.status, saved.status]).toEqual([201, 200]);
  });

  it("is told as an empty file by the check that changes nothing", async () => {
    const answered = await send(user("author"), "POST", `${base(ws)}/validate`, { draft: draft() });
    const verdict = (await dataOf(answered)) as { valid: boolean; channels: { issues: object[] }[] };
    expect(verdict.valid).toBe(false);
    expect(verdict.channels[0]?.issues).toContainEqual(
      expect.objectContaining({ code: "empty", field: "media" }),
    );
  });

  it.each(["schedule", "publish", "queue"])("is refused by %s", async (road) => {
    const made = await dataOf(await send(user("author"), "POST", base(ws), { draft: draft() }));
    const answered = await send(
      user("owner"),
      "POST",
      `${base(ws)}/${made.id}/${road}`,
      road === "schedule"
        ? { local_due: "2099-01-05T09:00" }
        : road === "queue"
          ? { queue_id: await dailyQueue() }
          : {},
      { "idempotency-key": key() },
    );
    const error = await errorOf(answered);
    expect([answered.status, error?.details?.reason, error?.details?.issues]).toEqual([
      422,
      "variant_invalid",
      [{ variant: 0, key: "media", reason: "empty" }],
    ]);
  });
});

describe("a variable left in a draft at schedule and publish now", () => {
  const ROOT = variantOf("", "Hello {{name}}");
  const CLEAN = variantOf("", "Hello");
  const PART = { ...CLEAN, parts: [{ kind: "thread_reply", text: "Bye {{shop}} {{name}} {{shop}}" }] };
  const ARABIC = { ...variantOf("", "مرحبا {{name}}"), locale: "ar" };
  type Issue = { variant: number; key: string; reason: string; names: string[] };
  // [case, the variants, the issues the answer lists]
  const CASES: [string, Record<string, unknown>[], Issue[]][] = [
    ["the text", [ROOT], [{ variant: 0, key: "text", reason: "variable_unresolved", names: ["name"] }]],
    [
      "a part, each name once in order",
      [PART],
      [{ variant: 0, key: "parts.0", reason: "variable_unresolved", names: ["shop", "name"] }],
    ],
    [
      "a variant override of another locale",
      [CLEAN, ARABIC],
      [{ variant: 1, key: "text", reason: "variable_unresolved", names: ["name"] }],
    ],
  ];
  it.each(CASES.flatMap((row) => ["schedule", "publish"].map((route) => [route, ...row] as const)))(
    "%s: %s answers 422 variant_invalid naming the variables and changes nothing",
    async (route, _name, variants, issues) => {
      const made = await send(user("author"), "POST", base(ws), {
        draft: { variants: variants.map((variant) => ({ ...variant, channel_id: channel })) },
      });
      const created = await dataOf(made);
      const p: Planted = {
        post: created.id as string,
        version: created.version_id as string,
        variant: "",
        workspace: ws,
        channel,
      };
      p.variant = (await rowsOf("SELECT id FROM app.post_variants WHERE post_id = $1", [p.post]))[0]?.id;
      const before = await stateOf(p);
      const answered = await scheduleVia(route, p);
      const error = await errorOf(answered);
      expect([answered.status, error?.details?.reason, error?.details?.issues]).toEqual([
        422,
        "variant_invalid",
        issues,
      ]);
      expect(await stateOf(p)).toEqual(before);
    },
  );

  it("a draft with the value written in schedules", async () => {
    const p = await planted("Hello Sara");
    const answered = await scheduleVia("schedule", p);
    expect(answered.status).toBe(200);
  });
});

describe("the strict check at an edit", () => {
  // [case, the edited text, the issue the answer lists]
  const EDITS: [string, string, { variant: number; key: string; reason: string }][] = [
    ["a text over the provider's limit", "x".repeat(501), { variant: 0, key: "text", reason: "too_long" }],
    ["nothing to send", "", { variant: 0, key: "text", reason: "empty" }],
  ];
  it.each(EDITS)("%s answers 422 variant_invalid and admits nothing", async (_name, text, issue) => {
    const p = await plant("published");
    const before = await stateOf(p);
    const answered = await send(
      user("owner"),
      "POST",
      `${base(ws)}/${p.post}/edit`,
      { draft: { variants: [variantOf(p.channel, text)] } },
      { "idempotency-key": key(), ...ifMatch(p) },
    );
    const error = await errorOf(answered);
    expect([answered.status, error?.code, error?.details?.reason, error?.details?.issues]).toEqual([
      422,
      "unprocessable_content",
      "variant_invalid",
      [issue],
    ]);
    expect(await stateOf(p)).toEqual(before);
  });
});

describe("an edit of a post with two published targets", () => {
  // Both targets are published; the second one's stored text is empty, which the strict check would refuse today.
  async function twoTargets() {
    const second = await seedChannel(fx, ws, "connected", `pub-two-${++keyNo}`, "fixture_oauth");
    const p = await plant("published");
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, text, schedule_state, frozen_version_id,
           external_id, presence, published_at)
         VALUES ($1, $2, $3, '', 'settled', $4, 'remote-2', 'present', now() - interval '5 minutes')`,
        [ws, p.post, second, p.version],
      );
      await client.query("COMMIT");
    });
    return { p, second };
  }
  const editOf = (p: Planted, variants: unknown[]) =>
    send(
      user("owner"),
      "POST",
      `${base(ws)}/${p.post}/edit`,
      { draft: { variants } },
      {
        "idempotency-key": key(),
        ...ifMatch(p),
      },
    );

  it("an edit that leaves a target out answers 409 targets_missing and changes nothing", async () => {
    const { p } = await twoTargets();
    const before = await stateOf(p);
    const answered = await editOf(p, [variantOf(p.channel, "edited")]);
    const error = await errorOf(answered);
    expect([answered.status, error?.code, error?.details?.reason]).toEqual([
      409,
      "conflict",
      "targets_missing",
    ]);
    expect(await stateOf(p)).toEqual(before);
  });

  it("only the changed target is checked and sent", async () => {
    const { p, second } = await twoTargets();
    const answered = await editOf(p, [variantOf(p.channel, "edited"), variantOf(second, "")]);
    expect(answered.status).toBe(200);
    expect((await dataOf(answered)).operation_ids).toHaveLength(1);
  });
});

describe("a version that changes between the check and the write", () => {
  it.each(["schedule", "publish"])(
    "%s answers 409 conflict version_changed and changes nothing",
    async (route) => {
      const p = await planted("first");
      const saved = await dataOf(
        await send(
          user("author"),
          "POST",
          `${base(ws)}/${p.post}/save`,
          { draft: { variants: [variantOf(channel, "second")] } },
          { "if-match": `"${p.version}"` },
        ),
      );
      const newer = saved.version_id as string;
      await fx.admin(async (client) => {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [p.post, p.version]);
        await client.query("COMMIT");
      });
      const before = await stateOf(p);
      const outcome = await probeWhileHeld(
        fx.admin,
        {
          sql: `SET LOCAL session_replication_role = replica; UPDATE app.posts SET current_version_id = '${newer}' WHERE id = '${p.post}'`,
          params: [],
        },
        () => scheduleVia(route, p),
        [],
      );
      const error = await errorOf(outcome.response);
      expect([outcome.response.status, error?.code, error?.details?.reason]).toEqual([
        409,
        "conflict",
        "version_changed",
      ]);
      expect((await stateOf(p)).variants).toEqual(before.variants);
    },
  );
});

describe("the media of a scheduled post", () => {
  const withMedium = async (state: string | null) => {
    const p = await planted("with a medium");
    const asset = randomUUID();
    await fx.admin(async (client) => {
      if (state !== null) {
        await client.query(
          `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256)
           VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'm.mp4', 'video/mp4',
             'upload', $3::uuid, $4, decode(md5($1::text) || md5($2::text), 'hex'))`,
          [asset, ws, randomUUID(), state],
        );
      }
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,media}',
           jsonb_build_array(jsonb_build_object('media_id', $2::text, 'alt_text', null, 'crop', null))) WHERE id = $1`,
        [p.version, asset],
      );
      await client.query("COMMIT");
    });
    return p;
  };
  // [the medium, the status]
  const MEDIA: [string | null, number][] = [
    ["rejected", 422],
    [null, 422],
    ["processing", 200],
  ];
  it.each(MEDIA)("a %s medium answers %i", async (state, status) => {
    const p = await withMedium(state);
    const answered = await scheduleVia("schedule", p);
    expect(answered.status).toBe(status);
    if (status === 422) expect((await errorOf(answered))?.details?.reason).toBe("media_unavailable");
    expect((await stateOf(p)).variants[0]?.schedule_state).toBe(status === 200 ? "scheduled" : "draft");
  });

  // A draft saved before the channel's limit fell can hold more files than the limit now allows.
  it("more files than the channel takes answers variant_invalid naming the channel and its limit", async () => {
    const p = await planted("too many files");
    const media = Array.from({ length: 5 }, () => ({ media_id: randomUUID(), alt_text: null, crop: null }));
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        "UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,media}', $2::jsonb) WHERE id = $1",
        [p.version, JSON.stringify(media)],
      );
      await client.query("COMMIT");
    });
    const error = await errorOf(await scheduleVia("schedule", p));
    expect([error?.details?.reason, error?.details?.issues]).toEqual([
      "variant_invalid",
      [{ variant: 0, key: "media", reason: "too_many", channel_id: channel, limit: 4 }],
    ]);
  });
});

describe("what a schedule does to the post", () => {
  it("freezes the current version by relabelling it, without a copy", async () => {
    const p = await planted("freeze me");
    expect((await scheduleVia("schedule", p)).status).toBe(200);
    const after = await stateOf(p);
    expect(after.versions).toEqual([{ version_no: 1, kind: "scheduled" }]);
    expect(after.variants[0]?.frozen_version_id).toBe(p.version);
  });

  it.each(["needs_reconnect", "disconnected", "revoked_by_provider"])(
    "a %s channel answers 409 channel_not_connected",
    async (connection) => {
      const own = await seedChannel(fx, ws, connection, `pub-${randomUUID()}`, "fixture_oauth");
      const p = await planted("no channel", own);
      const answered = await scheduleVia("schedule", p);
      const error = await errorOf(answered);
      expect([answered.status, error?.code, error?.details?.reason]).toEqual([
        409,
        "conflict",
        "channel_not_connected",
      ]);
      expect((await stateOf(p)).variants[0]?.schedule_state).toBe("draft");
    },
  );

  it("a disabled channel is accepted: its operation waits paused", async () => {
    const own = await seedChannel(fx, ws, "disabled", `pub-${randomUUID()}`, "fixture_oauth");
    const p = await planted("disabled", own);
    expect((await scheduleVia("schedule", p)).status).toBe(200);
  });
});

describe("the time of a schedule in the workspace zone", () => {
  // [local time, the choice, the status, the reason or the instant]
  const TIMES: [string, string | undefined, number, string][] = [
    [ahead.gap, undefined, 422, "local_time_nonexistent"],
    [ahead.fold, undefined, 422, "local_time_ambiguous"],
    [ahead.fold, "earlier", 200, ahead.foldEarlierUtc],
    [ahead.fold, "later", 200, ahead.foldLaterUtc],
    [ahead.summer, undefined, 200, ahead.summerNewYorkUtc],
    ["2020-06-01T09:00", undefined, 422, "in_the_past"],
  ];
  it.each(TIMES)("%s with %s answers %i (%s)", async (localDue, fold, status, expected) => {
    const zoned = await seedWorkspace(fx, await seedOrganization(fx, user("owner").id));
    await addWorkspaceMember(fx, zoned, user("owner").id, "owner");
    await fx.admin((client) =>
      client.query("UPDATE app.workspaces SET default_tz = 'America/New_York' WHERE id = $1", [zoned]),
    );
    const zonedChannel = await seedChannel(fx, zoned, "connected", `pub-${randomUUID()}`, "fixture_oauth");
    const made = await dataOf(
      await send(user("owner"), "POST", base(zoned), { draft: { variants: [variantOf(zonedChannel)] } }),
    );
    const answered = await send(
      user("owner"),
      "POST",
      `${base(zoned)}/${made.id}/schedule`,
      { local_due: localDue, ...(fold === undefined ? {} : { fold }) },
      { "idempotency-key": key() },
    );
    expect(answered.status).toBe(status);
    if (status === 422) expect((await errorOf(answered))?.details?.reason).toBe(expected);
    else expect(new Date(String((await dataOf(answered)).due_at)).toISOString()).toBe(expected);
  });
});

const scheduleWith = (p: Planted, body: Record<string, unknown>) =>
  send(user("owner"), "POST", `${base(ws)}/${p.post}/schedule`, body, { "idempotency-key": key() });
const intentOf = async (p: Planted) =>
  (
    await rowsOf(
      `SELECT due_at, to_char(local_due, 'YYYY-MM-DD"T"HH24:MI') AS local_due, due_tz, due_disambiguation
       FROM app.post_variants WHERE id = $1`,
      [p.variant],
    )
  )[0];
const NEW_YORK = "America/New_York";

describe("the zone and the fold choice of a schedule", () => {
  it("a fold time saved with later keeps due_disambiguation and the later instant; unschedule clears it", async () => {
    const p = await planted("fold later");
    const answered = await scheduleWith(p, {
      local_due: ahead.fold,
      due_tz: NEW_YORK,
      fold: "later",
    });
    expect(answered.status).toBe(200);
    expect(await dataOf(answered)).toMatchObject({ due_tz: NEW_YORK, due_disambiguation: "later" });
    expect(await intentOf(p)).toMatchObject({ due_disambiguation: "later", local_due: ahead.fold });
    expect(new Date(String((await intentOf(p))?.due_at)).toISOString()).toBe(ahead.foldLaterUtc);
    expect((await scheduleVia("unschedule", p)).status).toBe(200);
    expect(await intentOf(p)).toMatchObject({ due_disambiguation: null, local_due: null, due_tz: null });
  });

  it("a time that happens once stores no choice, and publish now still works and stores none", async () => {
    const p = await planted("no fold");
    expect((await scheduleWith(p, { local_due: ahead.summer, due_tz: NEW_YORK })).status).toBe(200);
    expect((await intentOf(p))?.due_disambiguation).toBeNull();
    expect((await scheduleVia("unschedule", p)).status).toBe(200);
    expect((await scheduleVia("publish", p)).status).toBe(200);
    expect((await intentOf(p))?.due_disambiguation).toBeNull();
  });

  it("a schedule in a post zone other than the workspace zone stores due_tz, local_due and the derived due_at", async () => {
    const p = await planted("post zone");
    const answered = await scheduleWith(p, { local_due: ahead.summer, due_tz: "Africa/Cairo" });
    expect(answered.status).toBe(200);
    const stored = await intentOf(p);
    expect([stored?.due_tz, stored?.local_due, new Date(String(stored?.due_at)).toISOString()]).toEqual([
      "Africa/Cairo",
      ahead.summer,
      ahead.summerCairoUtc,
    ]);
  });

  it.each(["+02:00", "UTC+2", "Mars/Base", ""])(
    "%j in due_tz answers 422 with the reason invalid_zone",
    async (zone) => {
      const p = await planted("bad zone");
      const answered = await scheduleWith(p, { local_due: ahead.summer, due_tz: zone });
      expect(answered.status).toBe(422);
      expect((await errorOf(answered))?.details?.reason).toBe("invalid_zone");
      expect((await stateOf(p)).variants[0]?.schedule_state).toBe("draft");
    },
  );
});

describe("the zone names and the answers of a schedule", () => {
  it("Asia/Calcutta, the spelling of the picker list, is accepted and kept as given", async () => {
    const p = await planted("calcutta");
    expect((await scheduleWith(p, { local_due: ahead.summer, due_tz: "Asia/Calcutta" })).status).toBe(200);
    expect((await intentOf(p))?.due_tz).toBe("Asia/Calcutta");
  });

  it("a gap refusal carries the next valid time", async () => {
    const p = await planted("gap hint");
    const answered = await scheduleWith(p, { local_due: ahead.gap, due_tz: NEW_YORK });
    expect(answered.status).toBe(422);
    expect((await errorOf(answered))?.details).toMatchObject({
      reason: "local_time_nonexistent",
      next_valid_local: ahead.gapNextValid,
    });
  });

  it("the list and the detail answers carry local_due and due_disambiguation of each target", async () => {
    const p = await planted("answers");
    await scheduleWith(p, { local_due: ahead.fold, due_tz: NEW_YORK, fold: "earlier" });
    const detail = (await dataOf(await send(user("owner"), "GET", `${base(ws)}/${p.post}`)))
      .targets as Record<string, unknown>[];
    const list = (await (await send(user("owner"), "GET", base(ws))).json()) as {
      data: { id: string; targets: Record<string, unknown>[] }[];
    };
    const row = list.data.find((one) => one.id === p.post);
    for (const target of [detail[0], row?.targets[0]]) {
      expect(target).toMatchObject({ local_due: ahead.fold, due_disambiguation: "earlier" });
    }
  });
});

describe("the resolutions of an unclear operation come from the server", () => {
  const ALL = [
    { kind: "attest_published", step_up: true },
    { kind: "attest_not_executed", step_up: true },
    { kind: "supersede", step_up: true },
    { kind: "dismiss", step_up: false },
  ];
  // [seat, the resolutions the server lists]: the Owner, an Admin and the author may settle it; another Editor may not.
  const SEATS_AND_KINDS: [string, typeof ALL][] = [
    ["owner", ALL],
    ["admin", ALL],
    ["author", ALL],
    ["editor", []],
    ["viewer", []],
  ];
  it.each(SEATS_AND_KINDS)("%s sees %j", async (seat, expected) => {
    const p = await plant("in_flight");
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.operations SET state = 'needs_human' WHERE id = $1", [p.op]);
      await client.query("COMMIT");
    });
    const targets = (await dataOf(await send(user(seat), "GET", `${base(ws)}/${p.post}`))).targets as {
      operation: { resolutions: unknown };
    }[];
    expect(targets[0]?.operation.resolutions).toEqual(expected);
  });
});

describe("what a target's latest operation says about itself", () => {
  it("the list says what the latest operation of a target was doing", async () => {
    const p = await plant("published");
    await fx.admin((client) => plantOperation(client, p, "failed", "none", "delete"));
    const list = (await (await send(user("owner"), "GET", base(ws))).json()) as {
      data: { id: string; targets: Record<string, unknown>[] }[];
    };
    expect(list.data.find((one) => one.id === p.post)?.targets[0]).toMatchObject({
      operation_state: "failed",
      operation_kind: "delete",
    });
  });

  // The page counts the parts sent, and an agent is told by them not to send again.
  it("a thread's parts are listed with how each stands, to a session and to a key", async () => {
    const reply = { kind: "thread_reply", text: "two" };
    const p = await plant("scheduled", { variant: { ...variantOf(channel), parts: [reply] } });
    const bearer = { authorization: `Bearer ${await keyFor()}` };
    const answers = [
      await send(user("owner"), "GET", `${base(ws)}/${p.post}`),
      await fx.request(`${base(ws)}/${p.post}`, { headers: bearer, keyless: true }),
    ];
    for (const answer of answers) {
      const targets = (await dataOf(answer)).targets as { parts?: unknown }[];
      expect(targets[0]?.parts).toEqual([
        { part_index: 0, state: "pending" },
        { part_index: 1, state: "pending" },
      ]);
    }
  });

  it("the read says whether another send of the part is already out", async () => {
    const p = await plant("in_flight");
    const state = (op: string, value: string) =>
      fx.admin(async (client) => {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("UPDATE app.operations SET state = $2 WHERE id = $1", [op, value]);
        await client.query("COMMIT");
      });
    const read = async () => {
      const targets = (await dataOf(await send(user("owner"), "GET", `${base(ws)}/${p.post}`))).targets as {
        operation: { already_published: boolean };
      }[];
      return targets[0]?.operation.already_published;
    };
    await state(p.op as string, "superseded_after_unknown_outcome");
    await fx.admin(async (client) => {
      const later = await plantOperation(client, p, "needs_human", "possible");
      await client.query("UPDATE app.operations SET created_at = now() + interval '1 second' WHERE id = $1", [
        later,
      ]);
    });
    expect(await read()).toBe(false);
    await rowsOf(
      `INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind,
         external_id, source) VALUES ($1, $2, 0, 'accepted', 'receipt', 'post', 'ext-late', 'fixture')`,
      [p.workspace, p.op],
    );
    expect(await read()).toBe(true);
  });
});

// [case, how the target stands, the states of the sends made so far, how the three parts read]
const PARTS: [string, string, string[], string[]][] = [
  ["its first part failed", "schedule_state = 'settled'", ["failed"], ["failed", "cancelled", "cancelled"]],
  ["it was dropped", "schedule_state = 'settled'", ["cancelled"], ["cancelled", "cancelled", "cancelled"]],
  ["it missed its time", "schedule_state = 'settled'", ["missed"], ["missed", "cancelled", "cancelled"]],
  [
    "a middle part failed",
    "schedule_state = 'settled'",
    ["published", "failed"],
    ["published", "failed", "cancelled"],
  ],
  ["it is a draft again", "schedule_state = 'draft'", ["cancelled"], ["cancelled", "cancelled", "cancelled"]],
  ["it is being sent", "schedule_state = 'in_progress'", ["published"], ["published", "pending", "pending"]],
  [
    "a client holds it",
    "schedule_state = 'settled', held_at = now()",
    ["cancelled"],
    ["cancelled", "pending", "pending"],
  ],
  [
    "a restore holds it",
    "schedule_state = 'settled', restore_held_at = now()",
    ["published"],
    ["published", "pending", "pending"],
  ],
];

describe("a thread's part with no send says whether one is still to come", () => {
  it.each(PARTS)("%s", async (_name, set, sent, read) => {
    const reply = { kind: "thread_reply", text: "two" };
    const p = await plant("scheduled", { variant: { ...variantOf(channel), parts: [reply, reply] } });
    for (const [part, state] of sent.entries()) {
      await fx.admin((client) => plantOperation(client, p, state, "none", "publish", part));
    }
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(`UPDATE app.post_variants SET ${set} WHERE id = $1`, [p.variant]);
      await client.query("COMMIT");
    });
    const targets = (await dataOf(await send(user("owner"), "GET", `${base(ws)}/${p.post}`))).targets as {
      parts: { state: string }[];
    }[];
    expect(targets[0]?.parts.map((part) => part.state)).toEqual(read);
  });
});

// A first part that went out leaves its target saying so.
const firstPartOut = (p: Planted) =>
  fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.operations SET state = 'published', effect = 'confirmed' WHERE id = $1", [
      p.op,
    ]);
    await client.query(
      "UPDATE app.post_variants SET published_at = now(), external_id = 'remote-1' WHERE id = $1",
      [p.variant],
    );
    await client.query("COMMIT");
  });

// The post's last part is of unknown outcome, sent again by a person, then proved to have gone through.
async function stoppedSend(parts: number, refused = false) {
  const reply = { kind: "thread_reply", text: "two" };
  const variant = { ...variantOf(channel), parts: [reply] };
  const p = await plant("in_flight", parts > 1 ? { variant } : {});
  let unknown = p.op as string;
  if (parts > 1) {
    await firstPartOut(p);
    unknown = await fx.admin((client) => plantOperation(client, p, "needs_human", "possible", "publish", 1));
  } else {
    await rowsOf("UPDATE app.operations SET state = 'needs_human' WHERE id = $1 RETURNING id", [unknown]);
  }
  const again = await sendAgainThenProve(fx, user("owner").cookie, { workspace: ws, op: unknown }, refused);
  return { p, proved: unknown, again };
}

const readTarget = async (p: Planted) =>
  (
    (await dataOf(await send(user("owner"), "GET", `${base(ws)}/${p.post}`))).targets as {
      operation: { id: string; state: string; kind: string };
      evidence: unknown[];
      attempts: unknown[];
      actions: string[];
      parts?: { state: string }[];
    }[]
  )[0];
const listedTarget = async (p: Planted) => {
  const list = (await (await send(user("owner"), "GET", `${base(ws)}?limit=100`)).json()) as {
    data: { id: string; targets: Record<string, unknown>[] }[];
  };
  return list.data.find((one) => one.id === p.post)?.targets[0];
};
const calendarItem = async (p: Planted) => {
  const day = 86_400_000;
  const [from, to] = [-day, day].map((offset) => new Date(Date.now() + offset).toISOString());
  const answer = await send(user("owner"), "GET", `/api/v1/workspaces/${ws}/calendar?from=${from}&to=${to}`);
  const found = (await answer.json()) as { data: { items: { variant_id: string }[] } };
  return found.data.items.find((one) => one.variant_id === p.variant);
};

describe("a send made again beside the one that went out", () => {
  const stopped = { state: "cancelled", reason_code: "already_published" };
  const failed = { state: "failed", reason_code: null };
  it.each([
    ["a single post, the resend stopped", 1, false, stopped],
    ["a thread's second part, the resend stopped", 2, false, stopped],
    ["a single post, the resend refused", 1, true, failed],
    ["a thread's second part, the resend refused", 2, true, failed],
  ])("%s: the page, the list and the calendar name the send that went out", async (_name, parts, no, end) => {
    const { p, proved, again } = await stoppedSend(parts, no);
    const left = await rowsOf("SELECT state, reason_code FROM app.operations WHERE id = $1", [again]);
    expect(left).toEqual([end]);
    const read = await readTarget(p);
    expect(read?.operation).toMatchObject({ id: proved, state: "published", kind: "publish" });
    expect([read?.evidence.length, read?.attempts.length]).toEqual([1, 1]);
    expect(read?.actions).toEqual(["edit", "delete", "duplicate"]);
    const states = parts > 1 ? ["published", "published"] : undefined;
    expect(read?.parts?.map((part) => part.state)).toEqual(states);
    expect(await listedTarget(p)).toMatchObject({ operation_state: "published", operation_kind: "publish" });
    expect(await calendarItem(p)).toMatchObject({
      state: "published",
      actions: ["edit", "delete", "duplicate"],
      move_reason: "post_published",
    });
  });

  it("an edit made after it is what the page names", async () => {
    const { p } = await stoppedSend(1);
    const route = routeNamed("edit");
    expect((await call(user("owner"), route, p)).status).toBe(okOf(route));
    expect((await readTarget(p))?.operation).toMatchObject({ kind: "edit" });
    expect(await listedTarget(p)).toMatchObject({ operation_kind: "edit" });
    // The edit still waits, so it is the one thing left to stop.
    expect(await calendarItem(p)).toMatchObject({ state: "published", actions: ["cancel", "duplicate"] });
    const edit = (await readTarget(p))?.operation.id as string;
    await refuseSend(fx, ws, edit);
    expect((await readTarget(p))?.operation).toMatchObject({ id: edit, kind: "edit", state: "failed" });
    expect(await listedTarget(p)).toMatchObject({ operation_kind: "edit", operation_state: "failed" });
  });
});

describe("the actions of the post detail come from the server", () => {
  // [stage, seat, the actions the server lists]
  const ACTIONS: [Stage, string, string[]][] = [
    ["draft", "viewer", []],
    ["draft", "editor", ["schedule", "publish_now", "duplicate"]],
    ["scheduled", "editor", ["schedule", "publish_now", "unschedule", "duplicate"]],
    ["published", "editor", ["edit", "delete", "duplicate"]],
    ["in_flight", "approver", []],
  ];
  it.each(ACTIONS)("a %s target shows the %s %j", async (stage, seat, expected) => {
    const p = await plant(stage);
    const targets = (await dataOf(await send(user(seat), "GET", `${base(ws)}/${p.post}`))).targets as {
      actions: string[];
    }[];
    expect(targets[0]?.actions).toEqual(expected);
  });
});

describe("a post a person said went out, with no id from the network", () => {
  it("offers no edit and no delete, and says it was confirmed by a person", async () => {
    const p = await plant("published");
    await fx.admin(async (client) => {
      await client.query("UPDATE app.post_variants SET external_id = NULL WHERE id = $1", [p.variant]);
      const op = (await client.query("SELECT id FROM app.operations WHERE variant_id = $1", [p.variant]))
        .rows[0].id;
      await client.query(
        `INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind, source)
           VALUES ($1, $2, 0, 'human_confirmed', 'human', 'post', 'resolver')`,
        [p.workspace, op],
      );
    });
    const targets = (await dataOf(await send(user("editor"), "GET", `${base(ws)}/${p.post}`))).targets;
    expect((targets as object[])[0]).toMatchObject({
      actions: ["duplicate"],
      no_remote_id: true,
      confirmed_by_person: true,
    });
  });

  // The list shows the time of the latest send, and names it as the post's page does.
  it("says in the list whose word the time is", async () => {
    const [word, answer] = [await plant("published"), await plant("published")];
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind, source)
           SELECT workspace_id, id, 0, 'human_confirmed', 'human', 'post', 'resolver'
             FROM app.operations WHERE variant_id = $1`,
        [word.variant],
      ),
    );
    const listed = (await (await send(user("editor"), "GET", `${base(ws)}?limit=100`)).json()) as {
      data: { id: string; confirmed_by_person?: boolean }[];
    };
    const said = (p: Planted) => listed.data.find((row) => row.id === p.post)?.confirmed_by_person;
    expect([said(word), said(answer)]).toEqual([true, false]);
  });
});

// The page says what the person can do about it, so it is told to every signed-in reader, not only with the attempts.
describe("a video the network will not take from the account now", () => {
  it.each([
    ["the account may not upload", "video_quota", true],
    ["any other wait", "rate_limited", undefined],
  ])("is marked on the post page while it waits because %s", async (_name, code, marked) => {
    const p = await plant("in_flight");
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `UPDATE app.operations SET state = 'paused', effect = 'none', reason_code = 'provider_cooldown'
           WHERE id = $1`,
        [p.op],
      );
      await client.query(
        `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect,
           provider_code) VALUES ($1, $2, 1, 'prepare', 1, 'none', $3)`,
        [p.workspace, p.op, code],
      );
      await client.query("COMMIT");
    });
    const page = await dataOf(await send(user("viewer"), "GET", `${base(ws)}/${p.post}`));
    expect((page.targets as { video_refused?: boolean }[])[0]?.video_refused).toBe(marked);
  });
});

// Runs before the block below, which confirms posts of the same organization and so ends the wait of any later one.
describe("the post detail's waiting state", () => {
  it.each([
    ["a live event", "NULL", "NULL", true],
    ["a delivered event", "now()", "NULL", false],
    ["a dead-lettered event", "NULL", "now()", false],
  ])(
    "marks a target as confirming only with %s on its publish operation",
    async (_name, sent, dead, expected) => {
      const p = await plant("published");
      await fx.admin(async (client) => {
        const op = (await client.query("SELECT id FROM app.operations WHERE variant_id = $1", [p.variant]))
          .rows[0].id;
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("UPDATE app.operations SET external_id = 'remote-1' WHERE id = $1", [op]);
        await client.query("COMMIT");
        await client.query(
          `INSERT INTO app.outbox (workspace_id, type, payload, dispatched_at, dead_at)
         VALUES ($1, 'operation.published', jsonb_build_object('operation_id', $2::uuid), ${sent}, ${dead})`,
          [p.workspace, op],
        );
      });
      const answered = await send(user("owner"), "GET", `${base(ws)}/${p.post}`);
      const data = ((await answered.json()) as { data: { targets: { confirming?: boolean }[] } }).data;
      expect(data.targets[0]?.confirming).toBe(expected);
    },
  );

  it("never marks a target as confirming when its provider cannot read back, even with a live event", async () => {
    const p = await plant("published", { channel: blindChannel });
    await fx.admin(async (client) => {
      const op = (await client.query("SELECT id FROM app.operations WHERE variant_id = $1", [p.variant]))
        .rows[0].id;
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.operations SET external_id = 'remote-1' WHERE id = $1", [op]);
      await client.query("COMMIT");
      await client.query(
        `INSERT INTO app.outbox (workspace_id, type, payload)
         VALUES ($1, 'operation.published', jsonb_build_object('operation_id', $2::uuid))`,
        [p.workspace, op],
      );
    });
    const answered = await send(user("owner"), "GET", `${base(ws)}/${p.post}`);
    const data = (
      (await answered.json()) as { data: { targets: { confirms?: boolean; confirming?: boolean }[] } }
    ).data;
    expect([data.targets[0]?.confirms, data.targets[0]?.confirming]).toEqual([false, false]);
  });
});

describe("the post detail's confirmation fields", () => {
  const confirmRead = async (p: Planted, secondsAgo: number) =>
    fx.admin(async (client) => {
      const op = (await client.query("SELECT id FROM app.operations WHERE variant_id = $1", [p.variant]))
        .rows[0].id;
      await client.query(
        `INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, external_id, source, observed_at)
         VALUES ($1, $2, 'verified', 'read_back', 'post', 'remote-1', 'adapter', now() - make_interval(secs => $3::float8))`,
        [p.workspace, op, secondsAgo],
      );
    });
  const detail = async (who: User, workspace: string, p: Planted) => {
    const answered = await send(who, "GET", `${base(workspace)}/${p.post}`);
    return { status: answered.status, text: await answered.text() };
  };

  it("marks first_confirmed on the post that holds the organization's first read-back and confirms on a target whose provider reads back, and on no other post", async () => {
    const [first, later] = [await plant("published"), await plant("published")];
    await confirmRead(first, 120);
    await confirmRead(later, 60);
    const read = async (p: Planted) => {
      const answered = await detail(user("owner"), ws, p);
      const data = (
        JSON.parse(answered.text) as {
          data: { first_confirmed?: boolean; targets: { confirms?: boolean }[] };
        }
      ).data;
      return [answered.status, data.first_confirmed, data.targets[0]?.confirms];
    };
    expect(await read(first)).toEqual([200, true, true]);
    expect(await read(later)).toEqual([200, false, true]);
  });

  it("never shows confirms or first_confirmed to a reader of another workspace, whose request is a 404", async () => {
    const mine = await plant("published");
    await confirmRead(mine, 30);
    const through = await detail(user("foreign"), other, mine);
    const reverse = await detail(user("foreign"), ws, mine);
    for (const answered of [through, reverse]) {
      expect(answered.status).toBe(404);
      expect(answered.text).not.toContain("first_confirmed");
      expect(answered.text).not.toContain("confirms");
      expect(answered.text).not.toContain("confirming");
    }
  });

  it("derives first_confirmed per organization: another organization's earlier read-back neither gives nor takes it", async () => {
    const [mine, foreign] = [
      await plant("published"),
      await plant("published", { workspace: other, channel: otherChannel }),
    ];
    await confirmRead(await plant("published"), 900);
    await confirmRead(foreign, 600);
    await confirmRead(mine, 10);
    const flag = async (who: User, workspace: string, p: Planted) =>
      (JSON.parse((await detail(who, workspace, p)).text) as { data: { first_confirmed?: boolean } }).data
        .first_confirmed;
    expect(await flag(user("foreign"), other, foreign)).toBe(true);
    expect(await flag(user("admin"), ws, mine)).toBe(false);
  });
});

// A few minutes ahead: admission has taken the post, and no worker has.
const soon = () => new Date(Date.now() + 3 * 60_000).toISOString().slice(0, 16);
const versioned = (version: string) => ({ "if-match": `"${version}"`, "idempotency-key": key() });
const scheduleSoon = (who: User, p: Planted, version: string) =>
  send(
    who,
    "POST",
    `${base(ws)}/${p.post}/schedule`,
    { local_due: soon(), due_tz: "UTC" },
    versioned(version),
  );
async function waiting() {
  const p = await plant("draft");
  expect((await scheduleSoon(user("author"), p, p.version)).status).toBe(200);
  await admit();
  expect((await operationsOf(p, "publish")).map((row) => row.state)).toEqual(["pending"]);
  return p;
}
// The words as they are saved now, and the channels the answer says still send the old ones.
async function mend(who: User, p: Planted) {
  const answered = await send(
    who,
    "PATCH",
    `${base(ws)}/${p.post}`,
    { draft: { variants: [variantOf(channel, "mended")] } },
    versioned(p.version),
  );
  expect(answered.status).toBe(200);
  const saved = await dataOf(answered);
  return { version: saved.version_id as string, pending: saved.pending_changes as string[] };
}
const sendsOf = (p: Planted) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT id, state, frozen_version_id AS version FROM app.operations WHERE variant_id = $1 AND kind = 'publish'
             AND state NOT IN ('failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome') ORDER BY created_at`,
          [p.variant],
        )
      ).rows as { id: string; state: string; version: string }[],
  );
const dueNow = (p: Planted) =>
  fx.admin((client) =>
    client.query(
      "UPDATE app.operations SET next_attempt_at = now() - interval '1 second' WHERE variant_id = $1",
      [p.variant],
    ),
  );
const unsentOf = async (p: Planted) => {
  const shown = await send(user("owner"), "GET", `${base(ws)}/${p.post}`);
  const { targets } = await dataOf(shown);
  return (targets as { unscheduled_change: boolean }[]).map((target) => target.unscheduled_change);
};
// The state a row is left in by a road this test does not drive.
const leftAs = (op: string, state: string, set: string, schedule: string) =>
  fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`UPDATE app.operations SET state = $2, ${set} WHERE id = $1`, [op, state]);
    await client.query(
      "UPDATE app.post_variants SET schedule_state = $2 WHERE id = (SELECT variant_id FROM app.operations WHERE id = $1)",
      [op, schedule],
    );
    await client.query("COMMIT");
  });

describe("a typo mended three minutes before goes out mended, once", () => {
  it("is planned again with the new words, and the old send is gone", async () => {
    const p = await waiting();
    const saved = await mend(user("author"), p);
    expect((await scheduleSoon(user("author"), p, saved.version)).status).toBe(200);
    await admit();
    expect(await sendsOf(p)).toMatchObject([{ state: "pending", version: saved.version }]);
    expect((await operationsOf(p, "publish")).map((row) => row.state)).toEqual(["cancelled", "pending"]);
  });

  // The author of a post or a holder of publish.resolve: an Editor who wrote nothing is neither.
  it.each([
    ["author", 200],
    ["admin", 200],
    ["editor", 403],
  ])("planning an admitted post again answers the %s %i", async (seat, status) => {
    const p = await waiting();
    const saved = await mend(user("author"), p);
    expect((await scheduleSoon(user(seat), p, saved.version)).status).toBe(status);
    expect(await sendsOf(p)).toHaveLength(status === 200 ? 0 : 1);
  });

  it("a save that meets a claim keeps the claimed words, and the post can no longer be planned again", async () => {
    const p = await waiting();
    await dueNow(p);
    const raced = await withSystem(fx.db.pool("worker"), "ledger", async (tx) => {
      const taken = await tx.query(
        "SELECT id FROM app.claim_operations('publish.fixture_oauth', 500, 'w-race')",
      );
      expect(taken.rows.length).toBeGreaterThan(0);
      const saved = await mend(user("author"), p);
      // It waits for the claim to commit, so it is answered after this transaction ends.
      const replanned = scheduleSoon(user("author"), p, saved.version);
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { replanned };
    });
    expect((await raced.replanned).status).toBe(409);
    expect(await sendsOf(p)).toMatchObject([{ state: "claimed", version: p.version }]);
    expect(await unsentOf(p)).toEqual([true]);
  });
});

describe("a save on a waiting send names the channels that still send the old words", () => {
  it.each([
    ["pending", "in_progress"],
    ["blocked_reconnect", "held"],
  ])("while its send is %s", async (state, schedule) => {
    const p = await waiting();
    const [op] = await sendsOf(p);
    if (state === "blocked_reconnect") {
      await leftAs(op?.id as string, state, "blocked_since = now(), reason_code = 'pending'", schedule);
    }
    expect((await mend(user("author"), p)).pending).toEqual([p.variant]);
    expect(await unsentOf(p)).toEqual([true]);
  });
});

// A policy of one step an Admin answers. It asks nothing of a post until its author is marked.
const reviewPolicy = () =>
  fx.admin(async (client) => {
    const made = await client.query(
      "INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id",
      [ws],
    );
    const step = await client.query(
      `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
       VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
      [ws, made.rows[0].id],
    );
    await client.query(
      "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
      [ws, step.rows[0].id, user("admin").id],
    );
    return made.rows[0].id as string;
  });
const markAuthor = (needsApproval: boolean) =>
  fx.admin((client) =>
    client.query(
      "UPDATE app.workspace_members SET needs_approval = $3 WHERE workspace_id = $1 AND user_id = $2",
      [ws, user("author").id, needsApproval],
    ),
  );
const openRequests = async (p: Planted) =>
  (
    await fx.admin((client) =>
      client.query(
        "SELECT version_id AS version FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
        [p.post],
      ),
    )
  ).rows;

const answerLate = (who: User, op: string, answer: object) =>
  send(who, "POST", `/api/v1/workspaces/${ws}/operations/${op}/resolutions`, answer, {
    "idempotency-key": key(),
  });

describe("a mended late post that needs approval asks for it and sends nothing", () => {
  let policy: string;
  beforeAll(async () => {
    policy = await reviewPolicy();
  });
  afterAll(async () => {
    await markAuthor(false);
    await fx.admin((client) =>
      client.query("UPDATE app.approval_policies SET active = false WHERE id = $1", [policy]),
    );
  });

  it.each<[string, () => Record<string, unknown>]>([
    ["Publish now", () => ({ kind: "publish_late" })],
    ["a new time", () => ({ kind: "reschedule", local_due: soon() })],
  ])("after %s", async (_name, answer) => {
    await markAuthor(false);
    const p = await waiting();
    const [op] = await sendsOf(p);
    await leftAs(
      op?.id as string,
      "needs_human",
      "reason_code = 'past_due_after_reconnect', lateness_deadline = now() - interval '1 hour'",
      "held",
    );
    await markAuthor(true);
    const saved = await mend(user("author"), p);
    const resolved = await answerLate(user("author"), op?.id as string, {
      ...answer(),
      confirm_approval_reset: true,
    });
    expect(resolved.status, await resolved.clone().text()).toBe(200);
    expect((await dataOf(resolved)).awaiting_approval).toBe(true);
    await admit();
    expect(await openRequests(p)).toEqual([{ version: saved.version }]);
    expect(await sendsOf(p)).toEqual([]);
  });
});

describe("a post mended while its channel was away goes out mended", () => {
  it.each<[string, () => Record<string, unknown>]>([
    ["Publish now", () => ({ kind: "publish_late" })],
    ["a new time", () => ({ kind: "reschedule", local_due: soon() })],
  ])("after %s", async (_name, answer) => {
    const p = await waiting();
    const [op] = await sendsOf(p);
    await leftAs(
      op?.id as string,
      "needs_human",
      "reason_code = 'past_due_after_reconnect', lateness_deadline = now() - interval '1 hour'",
      "held",
    );
    const saved = await mend(user("author"), p);
    const resolved = await answerLate(user("author"), op?.id as string, answer());
    expect(resolved.status, await resolved.clone().text()).toBe(200);
    await admit();
    expect(await sendsOf(p)).toMatchObject([{ version: saved.version }]);
  });
});

describe("Publish now from a stale tab sends nothing and opens the conflict", () => {
  const ASKS: [string, string, () => Record<string, unknown>][] = [
    ["publish", "publish", () => ({})],
    ["schedule", "schedule", () => ({ local_due: "2099-01-05T09:00" })],
    ["add to queue", "queue", () => ({})],
  ];
  let queue: string;
  beforeAll(async () => {
    queue = await dailyQueue();
  });

  const REFUSED = ASKS.flatMap(([name, path, body]) =>
    (
      [
        ["a stale version", 412],
        ["no version", 428],
      ] as const
    ).map(([sent, status]) => [name, sent, status, path, body] as const),
  );
  it.each(REFUSED)(
    "%s by a session with %s answers %i and plans nothing",
    async (_name, sent, status, path, body) => {
      const p = await plant("draft");
      const given = path === "queue" ? { queue_id: queue } : body();
      await mend(user("author"), p);
      // Not through `send`, which names the version the post holds now.
      const answered = await fx.request(`${base(ws)}/${p.post}/${path}`, {
        method: "POST",
        headers: {
          cookie: user("author").cookie,
          ...(sent === "no version" ? { "idempotency-key": key() } : versioned(p.version)),
        },
        body: given,
      });
      expect(answered.status).toBe(status);
      expect((await stateOf(p)).variants[0]?.schedule_state).toBe("draft");
    },
  );

  it.each(ASKS)("%s by an API key may leave the version out", async (_name, path, body) => {
    const p = await plant("draft");
    const answered = await fx.request(`${base(ws)}/${p.post}/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${await keyFor()}`, "idempotency-key": key() },
      body: path === "queue" ? { queue_id: queue } : body(),
      keyless: true,
    });
    expect(answered.status).toBe(200);
  });
});
