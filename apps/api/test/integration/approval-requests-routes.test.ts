import { createHash, randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../support/canary.js";
import { seedFrozenVersion } from "../support/ledger-seed.js";
import { mintKey } from "../support/public-posts-world.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The route that withdraws an approval request carries no Idempotency-Key and answers a resend by state.
type User = { id: string; cookie: string };
let fx: Fixture;
let orgId: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS = ["owner", "admin", "editor", "approver"] as const;

const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
  actionWindows: { edit: 3600, delete: 3600 },
});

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
  const founder = await signedUser(fx, "areq-org");
  orgId = await seedOrganization(fx, founder.id);
  for (const seat of SEATS) users[seat] = await signedUser(fx, `areq-${seat}`);
}, 60_000);
afterAll(() => fx.close());

interface Planted {
  ws: string;
  post: string;
  variant: string;
  request: string;
}
type Db = Parameters<Parameters<Fixture["admin"]>[0]>[0];
async function plantPolicy(client: Db, ws: string): Promise<string> {
  const policy = (
    await client.query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [ws])
  ).rows[0].id as string;
  const step = (
    await client.query(
      `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
       VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
      [ws, policy],
    )
  ).rows[0].id as string;
  await client.query(
    "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
    [ws, step, user("approver").id],
  );
  return policy;
}

async function plantRequest(
  client: Db,
  o: { ws: string; post: string; version: string; policy: string; variant: string; state: string },
): Promise<string> {
  const scheduled = o.state === "scheduled";
  const plan = [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [user("approver").id] }];
  const request = (
    await client.query(
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
         state, variant_fingerprints, requested_by)
       VALUES ($1, $2, $3, 'publish', $4, 1, $5::jsonb, $6, $7::jsonb, $8) RETURNING id`,
      [
        o.ws,
        o.post,
        o.version,
        o.policy,
        JSON.stringify(plan),
        scheduled ? "approved" : "open",
        JSON.stringify({ [o.variant]: createHash("sha256").update(o.variant).digest("hex") }),
        user("editor").id,
      ],
    )
  ).rows[0].id as string;
  if (scheduled) {
    await client.query(
      `INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
       VALUES ($1, $2, $3, 'publish', 'areq-fingerprint', 'areq-digest')`,
      [o.ws, o.variant, request],
    );
  }
  return request;
}

// Puts the seats that are not exempt under the approval requirement, so what they write is covered.
const markAuthors = (ws: string) =>
  fx.admin((client) =>
    client.query(
      "UPDATE app.workspace_members SET needs_approval = true WHERE workspace_id = $1 AND user_id = ANY ($2::uuid[])",
      [ws, [user("editor").id, user("approver").id]],
    ),
  );

const unmarkAll = (ws: string) =>
  fx.admin((client) =>
    client.query("UPDATE app.workspace_members SET needs_approval = false WHERE workspace_id = $1", [ws]),
  );

// A covered post by the editor: a policy, a variant in the given state and an open request.
async function plant(state: "needs_approval" | "scheduled"): Promise<Planted> {
  const ws = await seedWorkspace(fx, orgId);
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  await markAuthors(ws);
  const channel = await seedChannel(fx, ws, "connected", unique("areq-channel"), "fixture_oauth");
  return fx.admin(async (client) => {
    const policy = await plantPolicy(client, ws);
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, $3) RETURNING id",
        [ws, user("editor").id, state === "scheduled" ? "scheduled" : "in_review"],
      )
    ).rows[0].id as string;
    const version = await seedFrozenVersion(client, ws, post, channel);
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, version]);
    const variant = (
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
           frozen_version_id)
         VALUES ($1, $2, $3, $4, now() + interval '1 day', '2099-06-01 09:00', 'UTC', $5) RETURNING id`,
        [ws, post, channel, state, version],
      )
    ).rows[0];
    const request = await plantRequest(client, { ws, post, version, policy, variant: variant.id, state });
    return { ws, post, variant: variant.id as string, request };
  });
}

const send = async (who: User, path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fx.request(path, {
    method: "POST",
    headers: {
      cookie: who.cookie,
      ...(path.endsWith("/decide") ? { "idempotency-key": crypto.randomUUID() } : {}),
      ...(await versionRead(fx, path)),
      ...headers,
    },
    body,
  });
const reasonOf = async (response: Response) => {
  const found = (await response.json()) as { error?: { code: string; details?: { reason?: string } } };
  return [response.status, found.error?.code, found.error?.details?.reason] as const;
};
const base = (p: Planted) => `/api/v1/workspaces/${p.ws}/approval-requests/${p.request}`;
const stateOf = async (request: string) =>
  (
    await fx.admin((client) =>
      client.query("SELECT state FROM app.approval_requests WHERE id = $1", [request]),
    )
  ).rows[0]?.state as string;
const grantCount = async (ws: string) =>
  (
    await fx.admin((client) =>
      client.query("SELECT count(*)::int AS n FROM app.approval_grants WHERE workspace_id = $1", [ws]),
    )
  ).rows[0].n as number;

describe("the withdraw route", () => {
  it("carries no Idempotency-Key and answers a resend with 409", async () => {
    const q = await plant("needs_approval");
    const withdrawn = await send(user("editor"), `${base(q)}/withdraw`);
    expect(withdrawn.status).toBe(200);
    expect(await stateOf(q.request)).toBe("withdrawn");
    const again = await send(user("editor"), `${base(q)}/withdraw`);
    expect(await reasonOf(again)).toEqual([409, "conflict", "request_not_open"]);
  });
});

// Makes the planted post one a key wrote, with a policy of the mode given, by one statement.
const giveToAgent = (p: Planted, mode: string) =>
  fx.admin((client) =>
    client.query(
      `WITH k AS (
         INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, never_expires_reason,
           created_by_actor_ref)
         VALUES ($1, $2, decode(repeat('01', 32), 'hex'), 'coverage key', ARRAY['posts:read'], 'a key planted for a test', $3)
         RETURNING id),
       kw AS (
         INSERT INTO app.api_key_workspaces (api_key_id, organization_id, workspace_id)
         SELECT id, $1, $4 FROM k RETURNING api_key_id),
       ap AS (
         INSERT INTO app.agent_policies (workspace_id, api_key_id, mode, daily_post_cap, allowed_kinds)
         SELECT $4, api_key_id, $5, 3, ARRAY['create_draft', 'schedule'] FROM kw RETURNING api_key_id)
       UPDATE app.posts SET author_kind = 'service', origin_principal = (SELECT api_key_id FROM ap)
         WHERE id = $6`,
      [
        orgId,
        randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase(),
        user("editor").id,
        p.ws,
        mode,
        p.post,
      ],
    ),
  );

describe("the post detail and the calendar tell a screen whether a policy covers the post", () => {
  const read = async (path: string) =>
    (await (await fx.request(path, { headers: { cookie: user("editor").cookie } })).json()) as {
      data: { approval_covers?: boolean; items?: { variant_id: string; approval_covers: boolean }[] };
    };
  const covers = async (p: Planted) => {
    const detail = await read(`/api/v1/workspaces/${p.ws}/posts/${p.post}`);
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const calendar = await read(
      `/api/v1/workspaces/${p.ws}/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    );
    const item = calendar.data.items?.find((one) => one.variant_id === p.variant);
    return [detail.data.approval_covers, item?.approval_covers];
  };

  it("is true under an active policy and false once it is off", async () => {
    const p = await plant("needs_approval");
    expect(await covers(p)).toEqual([true, true]);
    await fx.admin((client) =>
      client.query("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [p.ws]),
    );
    expect(await covers(p)).toEqual([false, false]);
  });

  it.each([
    ["a bounded agent's post, its holder marked", "bounded", true, [true, true]],
    ["a bounded agent's post, its holder unmarked", "bounded", false, [false, false]],
    ["a supervised agent's post, its holder unmarked", "supervised", false, [true, true]],
    ["a marked member's post", null, true, [true, true]],
    ["an unmarked member's post", null, false, [false, false]],
  ] as const)("under an active policy, %s is covered: %j", async (_title, mode, marked, expected) => {
    const p = await plant("needs_approval");
    if (mode) await giveToAgent(p, mode);
    if (!marked) await unmarkAll(p.ws);
    expect(await covers(p)).toEqual(expected);
  });

  it.each([
    [["csv"], [false, false]],
    [
      ["ui", "csv"],
      [true, true],
    ],
  ])("follows the origins the policy covers (%j)", async (origins, expected) => {
    const p = await plant("needs_approval");
    await fx.admin((client) =>
      client.query("UPDATE app.approval_policies SET covered_origins = $2 WHERE workspace_id = $1", [
        p.ws,
        origins,
      ]),
    );
    expect(await covers(p)).toEqual(expected);
  });
});

// The member-side reads and decisions. Every seat of the workspace plus a user with no seat is exercised against each
// route; a request is planted with the fingerprints the definers compute, so a decision can really be recorded.
type Seat = "owner" | "admin" | "editor" | "approver" | "viewer";
type LiveStep = { kind: "members"; approvers: string[] } | { kind: "role"; role_key: string };
interface Live extends Planted {
  version: string;
}

beforeAll(async () => {
  for (const name of ["viewer", "outsider", "ghost"]) users[name] = await signedUser(fx, `areq-${name}`);
  // Signed-in users all start with the same name, which would hide a reviewer list that names the wrong member.
  for (const [name, one] of Object.entries(users)) {
    await fx.admin((client) =>
      client.query('UPDATE auth."user" SET name = $2 WHERE id = $1', [one.id, `Member ${name}`]),
    );
  }
}, 60_000);

async function plantSteps(client: Db, ws: string, plan: (LiveStep & { step_no: number })[]): Promise<string> {
  const policy = (
    await client.query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [ws])
  ).rows[0].id as string;
  for (const step of plan) {
    const made = (
      await client.query(
        `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, role_key, min_approvals)
         VALUES ($1, $2, $3, $4, $5, 1) RETURNING id`,
        [ws, policy, step.step_no, step.kind, step.kind === "role" ? step.role_key : null],
      )
    ).rows[0].id as string;
    for (const approver of step.kind === "members" ? step.approvers : []) {
      await client.query(
        "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
        [ws, made, approver],
      );
    }
  }
  return policy;
}

// The variant went out `seconds` ago; the update runs past the triggers that would refuse the state change.
async function markPublished(client: Db, post: string, variant: string, seconds: number): Promise<void> {
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  await client.query(
    `UPDATE app.post_variants SET schedule_state = 'settled', presence = 'present', external_id = 'remote-1',
       published_at = now() - make_interval(secs => $2::float8) WHERE id = $1`,
    [variant, seconds],
  );
  await client.query("UPDATE app.posts SET status = 'published' WHERE id = $1", [post]);
  await client.query("COMMIT");
}

async function live(o: {
  author: Seat;
  steps: LiveStep[];
  kind?: "publish" | "edit";
  publishedSecondsAgo?: number;
}): Promise<Live> {
  const kind = o.kind ?? "publish";
  const ws = await seedWorkspace(fx, orgId);
  for (const seat of [...SEATS, "viewer"] as const) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  await addWorkspaceMember(fx, ws, user("ghost").id, "approver", "suspended");
  await markAuthors(ws);
  const channel = await seedChannel(fx, ws, "connected", unique("areq-channel"), "fixture_oauth");
  const plan = o.steps.map((step, at) => ({ step_no: at + 1, min_approvals: 1, ...step }));
  return fx.admin(async (client) => {
    const policy = await plantSteps(client, ws, plan);
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, $3) RETURNING id",
        [ws, user(o.author).id, kind === "publish" ? "in_review" : "scheduled"],
      )
    ).rows[0].id as string;
    const version = await seedFrozenVersion(client, ws, post, channel);
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, version]);
    const variant = (
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
           frozen_version_id)
         VALUES ($1, $2, $3, $4, now() + interval '1 day', '2099-06-01 09:00', 'UTC', $5) RETURNING id`,
        [ws, post, channel, kind === "publish" ? "needs_approval" : "scheduled", version],
      )
    ).rows[0].id as string;
    if (o.publishedSecondsAgo !== undefined)
      await markPublished(client, post, variant, o.publishedSecondsAgo);
    const fingerprint = (
      await client.query("SELECT app.approval_fingerprint_for($1, $2, $3, NULL) AS fp", [ws, variant, kind])
    ).rows[0].fp as string;
    const request = (
      await client.query(
        `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
           state, variant_fingerprints, requested_by)
         VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, 'open', $7::jsonb, $8) RETURNING id`,
        [
          ws,
          post,
          version,
          kind,
          policy,
          JSON.stringify(plan),
          JSON.stringify({ [variant]: fingerprint }),
          user(o.author).id,
        ],
      )
    ).rows[0].id as string;
    return { ws, post, variant, request, version };
  });
}

const get = (who: User, path: string) => fx.request(path, { headers: { cookie: who.cookie } });
const ROOT = (ws: string) => `/api/v1/workspaces/${ws}/approval-requests`;

type Answer = { data?: Record<string, unknown>; error?: { code: string; details?: { reason?: string } } };
async function shown(response: Response, route: string, request: string): Promise<unknown[]> {
  const body = (await response.json()) as Answer;
  if (!response.ok) return [response.status, body.error?.code, body.error?.details?.reason];
  const data = body.data ?? {};
  const results = (data.results ?? []) as { outcome: string; reason?: string }[];
  const items = (data.items ?? []) as { request_id: string }[];
  if (route === "list") return [200, items.some((item) => item.request_id === request)];
  if (route === "detail") return [200, data.request_id === request ? "found" : "other"];
  if (route === "bulk") return [200, results[0]?.outcome, results[0]?.reason];
  return [200, data.outcome];
}

// One workspace with a member for every seat, a second workspace that holds only the Approver, and a request for each
// setup, planted in two statements (the fingerprints are read from the variants the first statement wrote).
async function plantShared<K extends string>(
  setups: Record<K, { author: Seat; approvers: readonly Seat[] }>,
): Promise<{ ws: string; elsewhere: string; requests: Record<K, string> }> {
  const ws = await seedWorkspace(fx, orgId);
  for (const seat of [...SEATS, "viewer"] as const) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  await markAuthors(ws);
  const elsewhere = await seedWorkspace(fx, orgId);
  await addWorkspaceMember(fx, elsewhere, user("approver").id, "approver");
  const channel = await seedChannel(fx, ws, "connected", unique("areq-channel"), "fixture_oauth");
  const keys = Object.keys(setups) as K[];
  const fresh = () => keys.map(() => randomUUID());
  const [posts, versions, variants, requests] = [fresh(), fresh(), fresh(), fresh()];
  const authors = keys.map((key) => user(setups[key].author).id);
  const plans = keys.map((key) =>
    JSON.stringify([
      {
        step_no: 1,
        kind: "members",
        min_approvals: 1,
        approvers: setups[key].approvers.map((seat) => user(seat).id),
      },
    ]),
  );
  const snapshot = {
    version: 1,
    draft: {
      variants: [
        {
          channel_id: channel,
          locale: null,
          post_type: "text",
          text: "areq",
          parts: [],
          settings: {},
          media: [],
        },
      ],
    },
    resolved: {
      variants: [{ channel_id: channel, locale: null, settings: {} }],
      media: {},
      manifestDigest: {},
    },
  };
  await fx.admin(async (client) => {
    const policy = await plantSteps(client, ws, [
      { step_no: 1, kind: "members", approvers: [user("approver").id] },
    ]);
    await client.query(
      `WITH s AS (
         SELECT * FROM unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::uuid[]) AS t (post_id, version_id, variant_id, author_id)
       ), p AS (
         INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
           SELECT post_id, $1::uuid, 'user', author_id, 'in_review' FROM s
       ), v AS (
         INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
           SELECT version_id, $1::uuid, post_id, 1, 'scheduled', $6::jsonb, decode(repeat('ab', 32), 'hex'),
             gen_random_uuid() FROM s
       )
       INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
         frozen_version_id)
         SELECT variant_id, $1::uuid, post_id, $7::uuid, 'needs_approval', now() + interval '1 day',
           '2099-06-01 09:00', 'UTC', version_id FROM s`,
      [ws, posts, versions, variants, authors, JSON.stringify(snapshot), channel],
    );
    await client.query(
      `INSERT INTO app.approval_requests (id, workspace_id, post_id, version_id, kind, policy_id, policy_version,
         step_plan, state, variant_fingerprints, requested_by)
       SELECT request_id, $1::uuid, post_id, version_id, 'publish', $2::uuid, 1, plan::jsonb, 'open',
         jsonb_build_object(variant_id::text, app.approval_fingerprint_for($1::uuid, variant_id, 'publish', NULL)),
         author_id
       FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::uuid[], $7::uuid[], $8::text[])
         AS t (request_id, post_id, version_id, variant_id, author_id, plan)`,
      [ws, policy, requests, posts, versions, variants, authors, plans],
    );
  });
  return {
    ws,
    elsewhere,
    requests: Object.fromEntries(keys.map((key, at) => [key, requests[at]])) as Record<K, string>,
  };
}

const call = (route: string, who: User, root: string, request: string): Promise<Response> => {
  if (route === "list") return get(who, root);
  if (route === "detail") return get(who, `${root}/${request}`);
  if (route === "bulk") return send(who, `${root}/bulk-approve`, { request_ids: [request] });
  return send(who, `${root}/${request}/${route}`, route === "decide" ? { decision: "approve" } : {});
};

describe("every approval route answers by role", () => {
  // One workspace with a request for each situation: A (Approver and Editor in the step, written by the Owner), B
  // (only the Admin in the step) and C (written by the Editor, who is the one in the step). A request that a row
  // approves has its own copy, so no row meets another's decision.
  const SETUPS = {
    A0: { author: "owner", approvers: ["approver", "editor"] },
    A1: { author: "owner", approvers: ["approver", "editor"] },
    A2: { author: "owner", approvers: ["approver", "editor"] },
    A3: { author: "owner", approvers: ["approver", "editor"] },
    B0: { author: "owner", approvers: ["admin"] },
    C0: { author: "editor", approvers: ["editor"] },
  } as const;
  type Key = keyof typeof SETUPS;
  let home: { ws: string; elsewhere: string; requests: Record<Key, string> };
  beforeAll(async () => {
    home = await plantShared(SETUPS);
  });

  const NOT_FOUND = [404, "not_found", undefined];
  const NOT_IN_STEP = [403, "forbidden", "not_in_step"];

  // `foreign` asks through another workspace the same caller belongs to.
  const ROWS: { route: string; who: string; on: Key; foreign?: true; expect: unknown[] }[] = [
    { route: "list", who: "approver", on: "A0", expect: [200, true] },
    { route: "list", who: "editor", on: "A0", expect: [200, true] },
    { route: "list", who: "viewer", on: "A0", expect: [200, false] },
    { route: "list", who: "owner", on: "A0", expect: [200, false] },
    { route: "list", who: "outsider", on: "A0", expect: NOT_FOUND },
    { route: "detail", who: "approver", on: "A0", expect: [200, "found"] },
    { route: "detail", who: "viewer", on: "A0", expect: [200, "found"] },
    { route: "detail", who: "outsider", on: "A0", expect: NOT_FOUND },
    { route: "detail", who: "approver", on: "A0", foreign: true, expect: NOT_FOUND },
    { route: "decide", who: "approver", on: "A1", expect: [200, "approved"] },
    { route: "decide", who: "editor", on: "A2", expect: [200, "approved"] },
    { route: "decide", who: "approver", on: "B0", expect: NOT_IN_STEP },
    { route: "decide", who: "editor", on: "B0", expect: NOT_IN_STEP },
    { route: "decide", who: "viewer", on: "B0", expect: NOT_IN_STEP },
    { route: "decide", who: "editor", on: "C0", expect: [403, "forbidden", "self_approval_forbidden"] },
    { route: "decide", who: "outsider", on: "A0", expect: NOT_FOUND },
    { route: "decide", who: "approver", on: "A0", foreign: true, expect: NOT_FOUND },
    { route: "undo", who: "approver", on: "A0", expect: [403, "forbidden", "not_decider"] },
    { route: "undo", who: "outsider", on: "A0", expect: NOT_FOUND },
    { route: "bulk", who: "approver", on: "A3", expect: [200, "approved", undefined] },
    { route: "bulk", who: "approver", on: "B0", expect: [200, "refused", "not_in_step"] },
    { route: "bulk", who: "viewer", on: "B0", expect: [200, "refused", "not_in_step"] },
    { route: "bulk", who: "outsider", on: "A0", expect: NOT_FOUND },
  ];

  it("Viewer, Editor in and out of a step, Approver in and out, author, non-member, another workspace's id (404)", async () => {
    const answers: unknown[][] = [];
    for (const row of ROWS) {
      const request = home.requests[row.on];
      const root = ROOT(row.foreign ? home.elsewhere : home.ws);
      answers.push(await shown(await call(row.route, user(row.who), root, request), row.route, request));
    }
    expect(answers).toEqual(ROWS.map((row) => row.expect));
  });
});

const decide = (p: Planted, who: User, body: unknown) => send(who, `${ROOT(p.ws)}/${p.request}/decide`, body);
const decisionsOf = async (request: string) =>
  (
    await fx.admin((client) =>
      client.query(
        "SELECT count(*)::int AS n FROM app.approval_decisions WHERE request_id = $1 AND decision <> 'undone'",
        [request],
      ),
    )
  ).rows[0].n as number;
const alone = (): LiveStep[] => [{ kind: "members", approvers: [user("approver").id] }];

const DECISION_ROWS: {
  outcome: string;
  steps: () => LiveStep[];
  body: Record<string, string>;
  state: string;
  count: number;
  stale?: true;
}[] = [
  {
    outcome: "recorded",
    steps: () => [...alone(), { kind: "role", role_key: "admin" }],
    body: { decision: "approve" },
    state: "open",
    count: 1,
  },
  { outcome: "approved", steps: alone, body: { decision: "approve" }, state: "approved", count: 1 },
  {
    outcome: "rejected",
    steps: alone,
    body: { decision: "reject", note: "off brand" },
    state: "changes_requested",
    count: 1,
  },
  {
    outcome: "changes_requested",
    steps: alone,
    body: { decision: "request_changes", note: "shorten it" },
    state: "changes_requested",
    count: 1,
  },
  {
    outcome: "stale_version",
    steps: alone,
    body: { decision: "approve" },
    state: "open",
    count: 0,
    stale: true,
  },
];

describe("what a decision answers", () => {
  it.each(DECISION_ROWS)("$outcome is its own answer and state", async (row) => {
    const p = await live({ author: "editor", steps: row.steps() });
    if (row.stale)
      await fx.admin((client) =>
        client.query(
          "UPDATE app.approval_requests SET variant_fingerprints = '{}'::jsonb || jsonb_build_object($2::text, 'changed') WHERE id = $1",
          [p.request, p.variant],
        ),
      );
    const answered = await decide(p, user("approver"), row.body);
    expect(answered.status).toBe(200);
    const { data } = (await answered.json()) as { data: { outcome: string; request_state: string } };
    expect([data.outcome, data.request_state]).toEqual([row.outcome, row.state]);
    expect([await stateOf(p.request), await decisionsOf(p.request)]).toEqual([row.state, row.count]);
  });

  it.each([
    [{ decision: "reject" }],
    [{ decision: "request_changes", note: "  " }],
    [{ decision: "publish" }],
    [{ decision: "approve", note: "x".repeat(2001) }],
    [{ decision: "approve", extra: true }],
  ])("%j is refused with 400 before the request is read", async (body) => {
    const p = await live({ author: "editor", steps: alone() });
    expect((await decide(p, user("approver"), body)).status).toBe(400);
    expect(await decisionsOf(p.request)).toBe(0);
  });

  it("a resend of an approval answers 409 already_decided", async () => {
    const p = await live({ author: "editor", steps: alone() });
    expect((await decide(p, user("approver"), { decision: "approve" })).status).toBe(200);
    const again = await decide(p, user("approver"), { decision: "approve" });
    expect(await reasonOf(again)).toEqual([409, "conflict", "already_decided"]);
  });
});

// The post was edited and sent again: the answered request is closed and a newer one is open.
const sentAgain = (p: Live) =>
  fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.approval_requests SET state = 'withdrawn' WHERE id = $1", [p.request]);
    await client.query(
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
         state, variant_fingerprints, requested_by, created_at)
       SELECT workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan, 'open',
         variant_fingerprints, requested_by, clock_timestamp() FROM app.approval_requests WHERE id = $1`,
      [p.request],
    );
    await client.query("UPDATE app.posts SET status = 'in_review' WHERE id = $1", [p.post]);
    await client.query("COMMIT");
  });

describe("why the posts list and the post page say a request ended", () => {
  const note = (comment: string) => ({
    comment,
    name: "Member approver",
    via: null,
    former_member: false,
  });
  it.each([
    ["changes asked for", "request_changes", false, "changes_requested", note("shorten it")],
    ["rejected", "reject", false, "rejected", note("shorten it")],
    ["edited and sent again", "request_changes", true, null, null],
    ["approved", "approve", false, null, null],
  ] as const)("%s", async (_title, decision, again, kind, said) => {
    const p = await live({ author: "editor", steps: alone() });
    const body = decision === "approve" ? { decision } : { decision, note: "shorten it" };
    expect((await decide(p, user("approver"), body)).status).toBe(200);
    if (again) await sentAgain(p);
    const posts = `/api/v1/workspaces/${p.ws}/posts`;
    const { key } = await mintKey({ fx, org: orgId, ws: p.ws, owner: user("owner") }, ["posts:read"]);
    const asKey = (path: string) => fx.request(path, { headers: { authorization: `Bearer ${key}` } });
    const listed = async (answer: Response) =>
      ((await answer.json()) as { data: { approval_notice?: unknown }[] }).data[0];
    const shownOf = async (answer: Response) =>
      ((await answer.json()) as { data: { approval_notice?: unknown } }).data;

    const notice = kind === null ? null : { kind, request_id: p.request };
    expect((await listed(await get(user("viewer"), posts)))?.approval_notice).toEqual(notice);
    expect((await shownOf(await get(user("viewer"), `${posts}/${p.post}`))).approval_notice).toEqual(
      notice && { ...notice, note: said },
    );
    expect(await listed(await asKey(posts))).not.toHaveProperty("approval_notice");
    expect(await shownOf(await asKey(`${posts}/${p.post}`))).not.toHaveProperty("approval_notice");
  });
});

describe("a post nobody can approve", () => {
  it("is shown as such, cannot be sent again while nobody can, and opens a request once someone can", async () => {
    const p = await live({ author: "editor", steps: alone() });
    await fx.admin((client) =>
      client.query("UPDATE app.approval_requests SET state = 'no_eligible_approver' WHERE id = $1", [
        p.request,
      ]),
    );
    const members = (status: string) =>
      fx.admin((client) =>
        client.query(
          "UPDATE app.workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2",
          [p.ws, user("approver").id, status],
        ),
      );
    await members("suspended");
    const path = `/api/v1/workspaces/${p.ws}/posts/${p.post}`;
    const notice = async () =>
      ((await (await get(user("viewer"), path)).json()) as { data: { approval_notice: unknown } }).data
        .approval_notice;
    expect(await notice()).toEqual({ kind: "no_approver", request_id: p.request, note: null });

    const soon = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 16);
    const again = () =>
      send(
        user("editor"),
        `${path}/schedule`,
        { local_due: soon, due_tz: "UTC", variant_ids: [p.variant] },
        { "idempotency-key": randomUUID() },
      );
    expect(await reasonOf(await again())).toEqual([409, "conflict", "no_eligible_approver"]);
    await members("active");
    expect((await again()).status).toBe(200);
    expect(await notice()).toBeNull();
  });
});

describe("a change to a published post that nobody may approve", () => {
  it.each(["edit", "delete"])("is said on the post for a %s request", async (kind) => {
    const p = await live({ author: "editor", steps: alone(), kind: "edit", publishedSecondsAgo: 60 });
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        "UPDATE app.approval_requests SET kind = $2, state = 'no_eligible_approver' WHERE id = $1",
        [p.request, kind],
      );
      await client.query("COMMIT");
    });
    const notice = async () => {
      const answer = await get(user("viewer"), `/api/v1/workspaces/${p.ws}/posts/${p.post}`);
      return ((await answer.json()) as { data: { approval_notice: unknown } }).data.approval_notice;
    };
    expect(await notice()).toEqual({ kind: "no_approver", request_id: p.request, note: null });

    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, requested_by,
           lease_seconds, fencing_token)
         SELECT workspace_id, id, channel_id, 'fixture_oauth', 'publish.fixture_oauth', $2, 'published',
           'confirmed', 'S', now(), now(), now() + interval '2 hours', $3, $4, 60, 1
         FROM app.post_variants WHERE id = $1`,
        [p.variant, kind, randomUUID(), user("editor").id],
      );
      await client.query("COMMIT");
    });
    expect(await notice()).toBeNull();
  });
});

describe("a change to a published post that waits", () => {
  it("is named on the post a signed-in person reads, until the request closes", async () => {
    const p = await live({ author: "editor", steps: alone(), kind: "edit", publishedSecondsAgo: 60 });
    const waiting = async () => {
      const answer = await get(user("viewer"), `/api/v1/workspaces/${p.ws}/posts/${p.post}`);
      return ((await answer.json()) as { data: { waiting_edit: unknown } }).data.waiting_edit;
    };
    expect(await waiting()).toBe(p.request);
    await fx.admin((client) =>
      client.query("UPDATE app.approval_requests SET state = 'withdrawn' WHERE id = $1", [p.request]),
    );
    expect(await waiting()).toBeNull();
  });
});

describe("a client step of a request", () => {
  const clientStep = async (elsewhere?: string) => {
    const p = await live({ author: "editor", steps: alone() });
    await fx.admin(async (client) => {
      const contact = (workspace: string, email: string, name: string) =>
        client.query(
          "INSERT INTO app.portal_contacts (workspace_id, email, display_name) VALUES ($1, $2, $3) RETURNING id",
          [workspace, email, name],
        );
      const own = await contact(p.ws, "client-dana@example.test", "Client Dana");
      const contacts = [own.rows[0].id];
      if (elsewhere)
        contacts.unshift((await contact(elsewhere, "client-omar@example.test", "Other Omar")).rows[0].id);
      await client.query("UPDATE app.approval_requests SET step_plan = $2::jsonb WHERE id = $1", [
        p.request,
        JSON.stringify([{ step_no: 1, kind: "portal", min_approvals: 1, contacts }]),
      ]);
    });
    return p;
  };

  it("shows no name of a contact of another workspace", async () => {
    const other = await live({ author: "editor", steps: alone() });
    const p = await clientStep(other.ws);
    const answer = await get(user("owner"), `${ROOT(p.ws)}/${p.request}`);
    const { data } = (await answer.json()) as { data: { steps: { contacts: unknown }[] } };
    expect(data.steps[0]?.contacts).toEqual([{ name: "Client Dana" }]);
    expect(JSON.stringify(data)).not.toContain("Other Omar");
  });

  it.each([
    ["owner", [{ name: "Client Dana" }]],
    ["editor", []],
    ["viewer", []],
  ] as const)("names its contacts to an %s only where the portal list would", async (seat, contacts) => {
    const p = await clientStep();
    const answer = await get(user(seat), `${ROOT(p.ws)}/${p.request}`);
    const { data } = (await answer.json()) as {
      data: { steps: Record<string, unknown>[]; lateness_tolerance_minutes: number };
    };
    expect(data.steps[0]).toMatchObject({ contacts, live_grant: false });
    expect(data.lateness_tolerance_minutes).toBe(120);
    expect(JSON.stringify(data)).not.toContain("client-dana@");
  });
});

// A budget request holds a publish, so it carries the publish fingerprint of what it holds.
const budgetRequest = async (): Promise<Planted> => {
  const p = await plant("needs_approval");
  await fx.admin((client) =>
    client.query(
      `UPDATE app.approval_requests SET kind = 'budget', variant_fingerprints =
         jsonb_build_object($2::text, app.approval_fingerprint_for($1, $2::uuid, 'publish', NULL))
       WHERE id = $3`,
      [p.ws, p.variant, p.request],
    ),
  );
  return p;
};

describe("a budget request that nothing has changed under", () => {
  // Holds already: the decision compares what the post would publish.
  it("is approved through its own route, and the post is scheduled", async () => {
    const p = await budgetRequest();
    await unmarkAll(p.ws);

    const answer = await send(
      user("owner"),
      `/api/v1/workspaces/${p.ws}/budget-requests/${p.request}/decide`,
      {
        decision: "approve",
      },
    );

    expect(answer.status).toBe(200);
    expect(await stateOf(p.request)).toBe("approved");
    const [variant] = (
      await fx.admin((client) =>
        client.query("SELECT schedule_state FROM app.post_variants WHERE id = $1", [p.variant]),
      )
    ).rows;
    expect(variant).toEqual({ schedule_state: "scheduled" });
  });

  it.each(["list", "detail"])("is not reported stale in the %s answer", async (route) => {
    const p = await budgetRequest();

    const response = await call(route, user("approver"), ROOT(p.ws), p.request);

    expect(response.status).toBe(200);
    const data = ((await response.json()) as Answer).data ?? {};
    const items = (data.items ?? [data]) as { request_id: string; stale: boolean }[];
    expect(items.find((item) => item.request_id === p.request)).toMatchObject({ stale: false });
  });
});

const approved = async () => {
  const p = await live({ author: "editor", steps: alone() });
  expect((await decide(p, user("approver"), { decision: "approve" })).status).toBe(200);
  return p;
};
const undo = (p: Planted) => send(user("approver"), `${ROOT(p.ws)}/${p.request}/undo`);

// Makes the request an agent's whose key ended after it was made.
const askedByEndedAgent = (p: Planted) =>
  fx.admin(async (client) => {
    const key = await client.query(
      `INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, never_expires_reason,
         revoked_at, created_by_actor_ref)
       SELECT organization_id, $2, $3, 'ended agent', ARRAY['posts:create'], 'a test key', clock_timestamp(), $4
       FROM app.workspaces WHERE id = $1 RETURNING id`,
      [
        p.ws,
        randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase(),
        createHash("sha256").update(randomUUID()).digest(),
        user("editor").id,
      ],
    );
    await client.query(
      `INSERT INTO app.api_key_workspaces (api_key_id, organization_id, workspace_id)
       SELECT $2, organization_id, id FROM app.workspaces WHERE id = $1`,
      [p.ws, key.rows[0].id],
    );
    const agent = await client.query(
      `INSERT INTO app.agent_policies (workspace_id, api_key_id, mode, daily_post_cap, allowed_kinds)
       VALUES ($1, $2, 'bounded', 3, ARRAY['schedule']) RETURNING id`,
      [p.ws, key.rows[0].id],
    );
    await client.query("UPDATE app.approval_requests SET agent_policy_id = $2 WHERE id = $1", [
      p.request,
      agent.rows[0].id,
    ]);
  });

describe("undoing the approval of an agent whose key has ended since", () => {
  it("answers withdrawn, since no one could act on a new review", async () => {
    const p = await approved();
    await askedByEndedAgent(p);
    const answer = await undo(p);
    expect(await answer.json()).toMatchObject({ data: { request_id: p.request, state: "withdrawn" } });
    expect(await stateOf(p.request)).toBe("withdrawn");
  });
});

describe("undoing an approval", () => {
  const forced = (sql: string, request: string) =>
    fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(sql, [request]);
      await client.query("COMMIT");
    });

  it("inside the window reopens the request from step 1 and a second undo answers 403 not_decider", async () => {
    const p = await approved();
    expect(await grantCount(p.ws)).toBe(1);
    const first = await undo(p);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ data: { request_id: p.request, state: "open" } });
    expect(await stateOf(p.request)).toBe("open");
    expect(await reasonOf(await undo(p))).toEqual([403, "forbidden", "not_decider"]);
  });

  it.each([
    [
      "after the window",
      "UPDATE app.approval_decisions SET created_at = now() - interval '11 minutes' WHERE request_id = $1",
      "undo_window_closed",
    ],
    [
      "after admission consumed a grant",
      "UPDATE app.approval_grants SET consumed_at = now() WHERE request_id = $1",
      "grant_consumed",
    ],
    [
      "after a newer request of the post followed",
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
         state, cycle, variant_fingerprints, requested_by)
       SELECT workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan, 'open', 0,
         variant_fingerprints, requested_by FROM app.approval_requests WHERE id = $1`,
      "request_replaced",
    ],
    [
      "after a channel it named was published, with no grant used",
      `UPDATE app.post_variants SET published_at = now()
       WHERE post_id = (SELECT post_id FROM app.approval_requests WHERE id = $1)`,
      "grant_consumed",
    ],
  ])("%s answers 409", async (_name, sql, reason) => {
    const p = await approved();
    await forced(sql, p.request);
    expect(await reasonOf(await undo(p))).toEqual([409, "conflict", reason]);
    expect(await stateOf(p.request)).toBe("approved");
  });
});

describe("the page of a request whose post has no time any more", () => {
  const second = (): LiveStep[] => [...alone(), { kind: "members", approvers: [user("owner").id] }];
  const unschedule = (p: Planted) =>
    send(
      user("owner"),
      `/api/v1/workspaces/${p.ws}/posts/${p.post}/unschedule`,
      {},
      {
        "idempotency-key": unique("areq-unschedule"),
      },
    );

  it("opens after the post was unscheduled, with no schedule and the request's history", async () => {
    const p = await live({ author: "editor", steps: second() });
    expect((await decide(p, user("approver"), { decision: "approve" })).status).toBe(200);
    expect((await unschedule(p)).status).toBe(200);
    const answer = await get(user("approver"), `${ROOT(p.ws)}/${p.request}`);
    expect(answer.status).toBe(200);
    const { data } = (await answer.json()) as {
      data: { state: string; steps: unknown[]; decisions: unknown[]; variants: { schedule: unknown }[] };
    };
    expect(data.variants.map((one) => one.schedule)).toEqual([null]);
    expect(data.state).not.toBe("open");
    expect(data.state).toBe(await stateOf(p.request));
    expect([data.steps.length, data.decisions.length]).toEqual([2, 1]);
  });
});

describe("the final approval of an edit", () => {
  it("the decide route of a final edit approval outside the edit window answers edit_window_closed", async () => {
    const p = await live({
      author: "editor",
      kind: "edit",
      publishedSecondsAgo: 7200,
      steps: [{ kind: "members", approvers: [user("approver").id] }],
    });
    const answered = await send(user("approver"), `${ROOT(p.ws)}/${p.request}/decide`, {
      decision: "approve",
    });
    expect(await reasonOf(answered)).toEqual([409, "conflict", "edit_window_closed"]);
    expect(await stateOf(p.request)).toBe("open");
    expect(await grantCount(p.ws)).toBe(0);
  });
});

describe("the reviewers of a covered post", () => {
  const STEPS = (): LiveStep[] => [
    { kind: "members", approvers: [user("approver").id, user("ghost").id] },
    { kind: "role", role_key: "admin" },
  ];
  const detail = async (who: User, p: Planted) =>
    (await (await get(who, `/api/v1/workspaces/${p.ws}/posts/${p.post}`)).json()) as {
      data: { approval_reviewers?: unknown };
    };
  const nameOf = async (id: string) =>
    (await fx.admin((client) => client.query('SELECT name FROM auth."user" WHERE id = $1', [id]))).rows[0]
      .name as string;

  it("lists steps with names of active members only, no email or approver id, and is absent on an uncovered post", async () => {
    const p = await live({ author: "editor", steps: STEPS() });
    for (const seat of ["editor", "viewer"] as const) {
      const read = await detail(user(seat), p);
      expect(read.data.approval_reviewers).toEqual([
        {
          step_no: 1,
          kind: "members",
          min_approvals: 1,
          role_label: null,
          names: [await nameOf(user("approver").id)],
        },
        { step_no: 2, kind: "role", min_approvals: 1, role_label: "Admin", names: [] },
      ]);
      const text = JSON.stringify(read.data.approval_reviewers);
      const secrets = [user("approver"), user("ghost"), user("admin")].map((one) => one.id);
      expect(leaks(text, secrets)).toEqual([]);
      expect(text).not.toContain("@");
    }
    await fx.admin((client) =>
      client.query("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [p.ws]),
    );
    const uncovered = await detail(user("editor"), p);
    expect(uncovered.data).not.toBeUndefined();
    expect(Object.hasOwn(uncovered.data, "approval_reviewers")).toBe(false);
  });
});

describe("what the approval answers carry", () => {
  it("no address or user id of any member appears in the list, the detail or a bulk answer, for every role", async () => {
    const p = await live({
      author: "owner",
      steps: [{ kind: "members", approvers: [user("approver").id, user("editor").id] }],
    });
    const everyone = ["owner", "admin", "editor", "approver", "viewer", "ghost"].map((name) => user(name));
    const emails = (
      await fx.admin((client) =>
        client.query('SELECT email FROM auth."user" WHERE id = ANY ($1::uuid[])', [
          everyone.map((one) => one.id),
        ]),
      )
    ).rows.map((row) => row.email as string);
    const secrets = [...emails, ...everyone.map((one) => one.id)];
    for (const seat of ["owner", "admin", "editor", "approver", "viewer"] as const) {
      const who = user(seat);
      const reads = [await get(who, ROOT(p.ws)), await get(who, `${ROOT(p.ws)}/${p.request}`)];
      const texts: string[] = [];
      for (const read of reads) {
        expect(read.status).toBe(200);
        texts.push(await read.text());
      }
      expect(texts[1]).toContain(p.request);
      expect(texts.flatMap((text) => leaks(text, secrets))).toEqual([]);
    }
    const refused = await send(user("viewer"), `${ROOT(p.ws)}/bulk-approve`, { request_ids: [p.request] });
    expect(refused.status).toBe(200);
    const text = await refused.text();
    expect(text).toContain(p.request);
    expect(leaks(text, secrets)).toEqual([]);
  });
});

const BULK_SETUPS = {
  ok1: { author: "owner", approvers: ["approver"] },
  ok2: { author: "owner", approvers: ["approver"] },
  other: { author: "owner", approvers: ["admin"] },
  done: { author: "owner", approvers: ["approver"] },
  stale: { author: "owner", approvers: ["approver"] },
} as const;

describe("approving several requests at once", () => {
  it("approves the eligible items and reports a stale, an already decided and a not-in-step item each with its reason; a refused item does not undo the others", async () => {
    const home = await plantShared(BULK_SETUPS);
    const r = home.requests;
    const root = ROOT(home.ws);
    await send(user("approver"), `${root}/${r.done}/decide`, { decision: "approve" });
    await fx.admin((client) =>
      client.query(
        "UPDATE app.approval_requests SET variant_fingerprints = (SELECT jsonb_object_agg(k, 'changed') FROM jsonb_object_keys(variant_fingerprints) AS k) WHERE id = $1",
        [r.stale],
      ),
    );
    const ids = [r.ok1, r.other, r.done, r.stale, r.ok2];
    const answered = await send(user("approver"), `${root}/bulk-approve`, { request_ids: ids });
    expect(answered.status).toBe(200);
    const { data } = (await answered.json()) as {
      data: { results: { request_id: string; outcome: string; reason?: string }[] };
    };
    expect(data.results.map(({ outcome, reason }) => [outcome, reason])).toEqual([
      ["approved", undefined],
      ["refused", "not_in_step"],
      ["refused", "already_decided"],
      ["refused", "stale_version"],
      ["approved", undefined],
    ]);
    expect(data.results.map((row) => row.request_id)).toEqual(ids);
    expect(await Promise.all([r.ok1, r.ok2, r.other, r.stale].map(stateOf))).toEqual([
      "approved",
      "approved",
      "open",
      "open",
    ]);
  });
});

describe("approving several requests of which one is already the person's", () => {
  it("refuses only the request the approver's own app already decided", async () => {
    const home = await plantShared({
      mine: { author: "owner", approvers: ["approver"] },
      other: { author: "owner", approvers: ["approver"] },
    });
    const { mine, other } = home.requests;
    await fx.admin((client) =>
      client.query(
        `WITH k AS (
           INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, never_expires_reason,
             created_by_actor_ref)
           VALUES ($1, $2, decode(repeat('01', 32), 'hex'), 'their app', ARRAY['approvals:decide'],
             'a key planted for a test', $3)
           RETURNING id)
         INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
           acted_for)
         SELECT $4, $5, 1, 'agent', id, 'approve', 0, $3 FROM k`,
        [
          orgId,
          randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase(),
          user("approver").id,
          home.ws,
          mine,
        ],
      ),
    );

    const answered = await send(user("approver"), `${ROOT(home.ws)}/bulk-approve`, {
      request_ids: [mine, other],
    });

    expect(answered.status).toBe(200);
    const { data } = (await answered.json()) as { data: { results: unknown[] } };
    expect(data.results).toEqual([
      { request_id: mine, outcome: "refused", reason: "one_decider" },
      { request_id: other, outcome: "approved" },
    ]);
  });
});

describe("the size of a bulk approval", () => {
  it("refuses 26 requests or a repeated one before any is read", async () => {
    const p = await live({ author: "editor", steps: alone() });
    const many = Array.from({ length: 26 }, () => randomUUID());
    for (const request_ids of [many, [p.request, p.request]]) {
      const refused = await send(user("approver"), `${ROOT(p.ws)}/bulk-approve`, { request_ids });
      expect(refused.status).toBe(400);
    }
    expect(await stateOf(p.request)).toBe("open");
  });
});

const PAGING = {
  p0: { author: "owner", approvers: ["approver"] },
  p1: { author: "owner", approvers: ["approver"] },
  p2: { author: "owner", approvers: ["approver"] },
  p3: { author: "owner", approvers: ["approver"] },
  p4: { author: "owner", approvers: ["approver"] },
  p5: { author: "owner", approvers: ["approver"] },
} as const;
type PagingHome = Awaited<ReturnType<typeof plantShared<keyof typeof PAGING>>>;
type Page = { items: { request_id: string }[]; next_cursor: string | null };
const pageOf = async (ws: string, query: string): Promise<Page> => {
  const response = await get(user("approver"), `${ROOT(ws)}?${query}`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: Page }).data;
};

// p0 to p2 tie on one due time, p3 and p4 tie on a later one, and p5 has no due time at all.
async function seedPaging(): Promise<PagingHome> {
  const home = await plantShared(PAGING);
  await fx.admin(async (client) => {
    const move = (key: keyof typeof PAGING, due: string) =>
      client.query(
        `UPDATE app.post_variants SET due_at = $2::timestamptz
         WHERE id IN (SELECT jsonb_object_keys(variant_fingerprints)::uuid FROM app.approval_requests WHERE id = $1)`,
        [home.requests[key], due],
      );
    for (const key of ["p0", "p1", "p2"] as const) await move(key, "2099-06-01 06:00+00");
    for (const key of ["p3", "p4"] as const) await move(key, "2099-06-02 06:00+00");
    await client.query("UPDATE app.approval_requests SET variant_fingerprints = '{}'::jsonb WHERE id = $1", [
      home.requests.p5,
    ]);
  });
  return home;
}

function pagingOrder(home: PagingHome): string[] {
  const rank = (id: string) =>
    id === home.requests.p5 ? 2 : [home.requests.p3, home.requests.p4].includes(id) ? 1 : 0;
  return [...Object.values(home.requests)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

describe("the inbox pages by due time then id with no gap and no repeat", () => {
  let home: PagingHome;
  beforeAll(async () => {
    home = await seedPaging();
  });

  it.each([1, 2, 3, 4, 6])(
    "pages of %s hold every request once, in order, and the last page has no cursor",
    async (size) => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: Page = await pageOf(home.ws, `limit=${size}${cursor ? `&cursor=${cursor}` : ""}`);
        expect(page.items.length).toBeLessThanOrEqual(size);
        seen.push(...page.items.map((item) => item.request_id));
        cursor = page.next_cursor;
        pages += 1;
      } while (cursor !== null && pages < 20);
      expect(cursor).toBeNull();
      expect(pages).toBe(Math.ceil(6 / size));
      expect(seen).toEqual(pagingOrder(home));
    },
  );

  it.each([
    ["not base64 json", "%%%"],
    ["base64 of text", Buffer.from("hello").toString("base64url")],
    [
      "a key with another shape",
      Buffer.from(JSON.stringify({ due_at: "soon", id: "x" })).toString("base64url"),
    ],
    [
      "a key with a stray field",
      Buffer.from(JSON.stringify({ due_at: "infinity", id: randomUUID(), extra: 1 })).toString("base64url"),
    ],
  ])("a cursor that is %s answers 400", async (_name, cursor) => {
    const response = await get(user("approver"), `${ROOT(home.ws)}?cursor=${encodeURIComponent(cursor)}`);
    expect(response.status).toBe(400);
  });

  it("holds at most 50 to a page", async () => {
    expect((await get(user("approver"), `${ROOT(home.ws)}?limit=51`)).status).toBe(400);
    expect((await get(user("approver"), `${ROOT(home.ws)}?limit=50`)).status).toBe(200);
  });
});

const itemOutcomes = async (response: Response) =>
  ((await response.json()) as { data: { results: { outcome: string; reason?: string }[] } }).data.results.map(
    ({ outcome, reason }) => [outcome, reason],
  );

describe("a bulk approval touches only requests to publish", () => {
  it("refuses an edit and a delete request per item with its own reason and leaves them open", async () => {
    const home = await plantShared({
      ok: { author: "owner", approvers: ["approver"] },
      edit: { author: "owner", approvers: ["approver"] },
      remove: { author: "owner", approvers: ["approver"] },
    });
    const r = home.requests;
    await fx.admin(async (client) => {
      await client.query("UPDATE app.approval_requests SET kind = 'edit' WHERE id = $1", [r.edit]);
      await client.query("UPDATE app.approval_requests SET kind = 'delete' WHERE id = $1", [r.remove]);
    });
    const answered = await send(user("approver"), `${ROOT(home.ws)}/bulk-approve`, {
      request_ids: [r.ok, r.edit, r.remove],
    });
    expect(answered.status).toBe(200);
    expect(await itemOutcomes(answered)).toEqual([
      ["approved", undefined],
      ["refused", "not_publish"],
      ["refused", "not_publish"],
    ]);
    expect(await Promise.all([r.ok, r.edit, r.remove].map(stateOf))).toEqual(["approved", "open", "open"]);
  });

  const BROKEN = [
    [
      "a variant list the call cannot read",
      (request: string) =>
        `UPDATE app.approval_requests SET variant_fingerprints = '{"not-a-uuid": "x"}'::jsonb WHERE id = '${request}'`,
    ],
    [
      "a failure that has a refusal state and a message that is not a refusal",
      (request: string) => `CREATE FUNCTION public.bulk_route_break() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.request_id = '${request}' THEN RAISE EXCEPTION 'the decision store is broken' USING ERRCODE = '22023'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER bulk_route_break BEFORE INSERT ON app.approval_decisions
          FOR EACH ROW EXECUTE FUNCTION public.bulk_route_break()`,
    ],
  ] as const;
  it.each(BROKEN)("answers 500 and approves nothing when an item meets %s", async (_what, breakWith) => {
    const home = await plantShared({
      first: { author: "owner", approvers: ["approver"] },
      broken: { author: "owner", approvers: ["approver"] },
      last: { author: "owner", approvers: ["approver"] },
    });
    const r = home.requests;
    await fx.admin(async (client) => {
      await client.query(breakWith(r.broken));
    });
    const answered = await send(user("approver"), `${ROOT(home.ws)}/bulk-approve`, {
      request_ids: [r.first, r.broken, r.last],
    });
    expect(answered.status).toBe(500);
    expect(await Promise.all([r.first, r.broken, r.last].map(stateOf))).toEqual(["open", "open", "open"]);
  });
});

describe("a bulk approval gives each refused item the reason a single decision gives", () => {
  const alone = (item: { author: Seat; approvers: readonly Seat[] }) => plantShared({ item });
  it.each<[string, Seat, () => Promise<{ ws: string; request: string }>]>([
    [
      "self_approval_forbidden",
      "approver",
      async () => {
        const home = await alone({ author: "approver", approvers: ["approver"] });
        return { ws: home.ws, request: home.requests.item };
      },
    ],
    [
      "request_not_open",
      "approver",
      async () => {
        const home = await alone({ author: "owner", approvers: ["approver"] });
        await fx.admin((client) =>
          client.query("UPDATE app.approval_requests SET state = 'withdrawn' WHERE id = $1", [
            home.requests.item,
          ]),
        );
        return { ws: home.ws, request: home.requests.item };
      },
    ],
    [
      "role_lost",
      "viewer",
      async () => {
        const home = await alone({ author: "owner", approvers: ["viewer"] });
        return { ws: home.ws, request: home.requests.item };
      },
    ],
    [
      "not_found",
      "approver",
      async () => ({
        ws: (await alone({ author: "owner", approvers: ["approver"] })).ws,
        request: randomUUID(),
      }),
    ],
  ])("%s", async (reason, seat, make) => {
    const planted = await make();
    const answered = await send(user(seat), `${ROOT(planted.ws)}/bulk-approve`, {
      request_ids: [planted.request],
    });
    expect(answered.status).toBe(200);
    expect(await itemOutcomes(answered)).toEqual([["refused", reason]]);
  });
});

describe("a bulk approval honours a custom role's seat", () => {
  async function withCustomMember(ws: string, request: string, seated: boolean): Promise<User> {
    const member = await signedUser(fx, unique("areq-custom"));
    await fx.admin(async (client) => {
      const role = await client.query(
        `INSERT INTO app.roles (workspace_id, key, name, permissions)
         VALUES ($1, $2, 'Custom approver', ARRAY['posts.view', 'approval.decide']) RETURNING id`,
        [ws, `custom_${randomUUID().replaceAll("-", "").slice(-25)}`],
      );
      await client.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
        [ws, member.id, role.rows[0].id],
      );
      if (seated) {
        await client.query(
          `UPDATE app.approval_requests SET step_plan = jsonb_build_array(jsonb_build_object('step_no', 1,
             'kind', 'members', 'min_approvals', 1, 'approvers', jsonb_build_array($2::text))) WHERE id = $1`,
          [request, member.id],
        );
      }
    });
    return member;
  }

  it.each([
    [false, "refused", "not_in_step", "open"],
    [true, "approved", undefined, "approved"],
  ])("a custom role with approval.decide and a step seat %s: %s", async (seated, outcome, reason, state) => {
    const home = await plantShared({ item: { author: "owner", approvers: ["admin"] } });
    const member = await withCustomMember(home.ws, home.requests.item, seated);
    const answered = await send(member, `${ROOT(home.ws)}/bulk-approve`, {
      request_ids: [home.requests.item],
    });
    expect(await itemOutcomes(answered)).toEqual([[outcome, reason]]);
    expect(await stateOf(home.requests.item)).toBe(state);
  });
});

describe("the detail offers withdraw only to a member the withdraw route accepts", () => {
  it.each([
    ["an Editor who asked", "editor", true],
    ["an Approver who asked, who may not edit posts", "approver", false],
  ] as const)("%s: the detail and the route agree", async (_name, requester, offered) => {
    const p = await live({ author: requester, steps: [{ kind: "members", approvers: [user("admin").id] }] });
    const read = await get(user(requester), `${ROOT(p.ws)}/${p.request}`);
    expect(read.status).toBe(200);
    const { data } = (await read.json()) as { data: { can_withdraw: boolean } };
    expect(data.can_withdraw).toBe(offered);
    const withdrawn = await send(user(requester), `${ROOT(p.ws)}/${p.request}/withdraw`);
    expect(withdrawn.status === 200).toBe(offered);
  });
});
