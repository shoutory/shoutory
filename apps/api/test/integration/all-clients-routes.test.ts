import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { plantTarget } from "../support/calendar-plant.js";
import { seedFrozenVersion } from "../support/ledger-seed.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The all-clients reads of one organization: the clients table (O-01), the approvals queue (O-04) and the channel
// health list (O-05). Every one answers for the workspaces the caller reaches and for no other.
type User = { id: string; cookie: string };
type Db = Parameters<Parameters<Fixture["admin"]>[0]>[0];
let fx: Fixture;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};

interface Agency {
  org: string;
  clients: [string, string, string];
  foreign: { org: string; ws: string; name: string };
}
let agency: Agency;
const FOREIGN_NAME = "secret-client-name-of-another-organization";
const PRIVATE_NAME = "unreachable-client-name-of-this-organization";

const base = (org: string) => `/api/v1/organizations/${org}/all-clients`;
const ROUTES = ["", "/approvals", "/channels"] as const;

async function read(who: User, path: string) {
  const response = await fx.request(path, { headers: { cookie: who.cookie } });
  const text = await response.text();
  const body = JSON.parse(text) as {
    data?: Record<string, unknown>[];
    meta?: Record<string, unknown>;
    error?: Record<string, unknown>;
  };
  return { status: response.status, body, text };
}
// The request id is the one field that differs between two refusals of the same kind.
const refusalOf = (answer: { status: number; body: { error?: Record<string, unknown> } }) => {
  const { requestId: _ignored, ...rest } = answer.body.error ?? {};
  return [answer.status, rest] as const;
};
const idsOf = (rows: Record<string, unknown>[] | undefined, key = "workspace_id") =>
  (rows ?? []).map((row) => String(row[key])).sort();

beforeAll(async () => {
  fx = await startFixture();
  for (const name of ["founder", "multi", "single", "approver", "stranger", "foreign", "other"]) {
    users[name] = await signedUser(fx, `acl-${name}`);
  }
  const org = await seedOrganization(fx, user("founder").id);
  const clients = [
    await seedWorkspace(fx, org, unique("acl-one")),
    await seedWorkspace(fx, org, unique("acl-two")),
    await seedWorkspace(fx, org, PRIVATE_NAME),
  ] as Agency["clients"];
  const [a, b, c] = clients;
  await fx.admin((client) => client.query("UPDATE app.workspaces SET colour = '#3366cc' WHERE id = $1", [a]));
  for (const ws of [a, b]) await addWorkspaceMember(fx, ws, user("multi").id, "editor");
  await addWorkspaceMember(fx, a, user("single").id, "editor");
  await addWorkspaceMember(fx, a, user("approver").id, "approver");
  await addWorkspaceMember(fx, b, user("approver").id, "viewer");
  const foreignOrg = await seedOrganization(fx, user("foreign").id);
  const foreignWs = await seedWorkspace(fx, foreignOrg, FOREIGN_NAME);
  agency = { org, clients: [a, b, c], foreign: { org: foreignOrg, ws: foreignWs, name: FOREIGN_NAME } };
}, 90_000);
afterAll(() => fx.close());

describe("the all-clients clients table", () => {
  it("All-clients rows include only reachable workspaces", async () => {
    const [a, b, c] = agency.clients;
    const sorted = (...ids: string[]) => [...ids].sort();
    const founder = await read(user("founder"), base(agency.org));
    expect(founder.status).toBe(200);
    expect(idsOf(founder.body.data)).toEqual(sorted(a, b, c));
    const multi = await read(user("multi"), base(agency.org));
    expect(multi.status).toBe(200);
    expect(idsOf(multi.body.data)).toEqual(sorted(a, b));
    expect(multi.text).not.toContain(PRIVATE_NAME);
    expect(multi.body.data?.find((row) => row.workspace_id === a)).toMatchObject({ colour: "#3366cc" });
  });

  it("leaves out an archived client and one whose deletion was requested", async () => {
    const org = await seedOrganization(fx, user("founder").id);
    const live = await seedWorkspace(fx, org, unique("acl-live"));
    const archived = await seedWorkspace(fx, org, unique("acl-archived"));
    const pending = await seedWorkspace(fx, org, unique("acl-pending"));
    await fx.admin(async (client) => {
      await client.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [archived]);
      await client.query("UPDATE app.workspaces SET deletion_requested_at = now() WHERE id = $1", [pending]);
    });
    const other = await seedWorkspace(fx, org, unique("acl-second"));
    const answer = await read(user("founder"), base(org));
    expect(answer.status).toBe(200);
    expect(idsOf(answer.body.data)).toEqual([live, other].sort());
  });
});

describe("the all-clients refusals and non-inference", () => {
  it("refuses an absent organization, an unreachable one and a single-workspace member with one body", async () => {
    const reached = await read(user("multi"), base(agency.org));
    expect(reached.status).toBe(200);
    const absent = await read(user("multi"), base("00000000-0000-4000-8000-000000000000"));
    expect(absent.status).toBe(404);
    const refused = [
      await read(user("multi"), base(agency.foreign.org)),
      await read(user("single"), base(agency.org)),
      await read(user("stranger"), base(agency.org)),
      await read(user("foreign"), base(agency.org)),
    ];
    for (const one of refused) expect(refusalOf(one)).toEqual(refusalOf(absent));
    for (const one of [absent, ...refused]) {
      expect(one.text).not.toContain(FOREIGN_NAME);
      expect(one.text).not.toContain(PRIVATE_NAME);
    }
  });

  it("is not found for a personal organization and for a member who holds a suspended second seat", async () => {
    const reached = await read(user("multi"), base(agency.org));
    expect(reached.status).toBe(200);
    const personal = await fx.admin(async (client) => {
      const made = await client.query(
        "INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'personal') RETURNING id",
        [unique("acl-personal")],
      );
      await client.query(
        "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner')",
        [made.rows[0].id, user("founder").id],
      );
      return made.rows[0].id as string;
    });
    await seedWorkspace(fx, personal);
    await seedWorkspace(fx, personal);
    expect((await read(user("founder"), base(personal))).status).toBe(404);
    const org = await seedOrganization(fx, user("founder").id);
    const x = await seedWorkspace(fx, org);
    const y = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, x, user("single").id, "editor");
    await addWorkspaceMember(fx, y, user("single").id, "editor", "suspended");
    expect((await read(user("single"), base(org))).status).toBe(404);
  });
});

describe("the all-clients non-inference and isolation", () => {
  it("a member cannot infer an unreachable workspace's count from pagination totals", async () => {
    const org = await seedOrganization(fx, user("founder").id);
    const mine = [await seedWorkspace(fx, org), await seedWorkspace(fx, org)];
    for (const ws of mine) await addWorkspaceMember(fx, ws, user("multi").id, "viewer");
    const before = await read(user("multi"), `${base(org)}?limit=50`);
    const small = await read(user("multi"), `${base(org)}?limit=2`);
    expect(before.status).toBe(200);
    for (let n = 0; n < 60; n++) await seedWorkspace(fx, org);
    const after = await read(user("multi"), `${base(org)}?limit=50`);
    const smallAfter = await read(user("multi"), `${base(org)}?limit=2`);
    expect(idsOf(after.body.data)).toEqual(idsOf(before.body.data));
    expect(after.body.meta).toEqual(before.body.meta);
    expect(smallAfter.body.meta).toEqual(small.body.meta);
    expect(Object.keys(after.body.meta ?? {})).toEqual(["next_cursor"]);
    expect(after.body.meta?.next_cursor).toBeNull();
    expect(after.text).not.toMatch(/total|count|more/i);
  });

  it("cross-organization isolation: a workspace of another organization never appears in any all-clients read", async () => {
    for (const route of ROUTES) {
      const own = await read(user("founder"), `${base(agency.org)}${route}`);
      expect(own.status, route).toBe(200);
      expect(own.text, route).not.toContain(agency.foreign.ws);
      expect(own.text, route).not.toContain(FOREIGN_NAME);
      const crossed = await read(user("founder"), `${base(agency.foreign.org)}${route}`);
      expect(crossed.status, route).toBe(404);
      expect(crossed.text, route).not.toContain(FOREIGN_NAME);
    }
  });
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// A workspace holds one policy; a request names its own approvers in its step plan.
async function policyOf(client: Db, ws: string, approver: string): Promise<string> {
  const found = await client.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1", [ws]);
  if (found.rows[0]) return found.rows[0].id as string;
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
    [ws, step, approver],
  );
  return policy;
}

async function plantApproval(client: Db, ws: string, author: string, approver: string): Promise<string> {
  const policy = await policyOf(client, ws, approver);
  const channel = (
    await client.query(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'fixture-oauth', 'profile', $2, $2, 'connected') RETURNING id`,
      [ws, unique("acl-approval-channel")],
    )
  ).rows[0].id as string;
  const post = (
    await client.query(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'in_review') RETURNING id",
      [ws, author],
    )
  ).rows[0].id as string;
  const version = await seedFrozenVersion(client, ws, post, channel);
  const variant = (
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
         frozen_version_id)
       VALUES ($1, $2, $3, 'needs_approval', now() + interval '1 day', '2099-06-01 09:00', 'UTC', $4) RETURNING id`,
      [ws, post, channel, version],
    )
  ).rows[0].id as string;
  const plan = [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [approver] }];
  return (
    await client.query(
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
         state, variant_fingerprints, requested_by)
       VALUES ($1, $2, $3, 'publish', $4, 1, $5::jsonb, 'open', $6::jsonb, $7) RETURNING id`,
      [ws, post, version, policy, JSON.stringify(plan), JSON.stringify({ [variant]: sha(variant) }), author],
    )
  ).rows[0].id as string;
}

describe("the all-clients approvals queue", () => {
  it("O-04 lists only approvals of reachable workspaces", async () => {
    const [a, b, c] = agency.clients;
    const approver = user("approver").id;
    const author = user("founder").id;
    const other = user("other").id;
    await addWorkspaceMember(fx, c, other, "approver");
    await addWorkspaceMember(fx, agency.foreign.ws, other, "approver");
    const planted = await fx.admin(async (client) => ({
      decide: await plantApproval(client, a, author, approver),
      viewerRow: await plantApproval(client, b, author, approver),
      hidden: await plantApproval(client, c, author, other),
      foreign: await plantApproval(client, agency.foreign.ws, author, other),
    }));
    await fx.admin((client) =>
      client.query("UPDATE app.approval_requests SET created_at = now() - interval '3 days' WHERE id = $1", [
        planted.viewerRow,
      ]),
    );
    const answer = await read(user("approver"), `${base(agency.org)}/approvals`);
    expect(answer.status).toBe(200);
    const rows = answer.body.data ?? [];
    const byId = new Map(rows.map((row) => [row.request_id, row]));
    expect(byId.get(planted.decide)).toMatchObject({ workspace_id: a, may_decide: true });
    expect(byId.get(planted.viewerRow)).toMatchObject({ workspace_id: b, may_decide: false });
    expect(byId.has(planted.hidden)).toBe(false);
    expect(byId.has(planted.foreign)).toBe(false);
    const order = rows.map((row) => row.request_id);
    expect(order.indexOf(planted.viewerRow)).toBeLessThan(order.indexOf(planted.decide));
  });
});

const ATTENTION_POSTS = ["needs_attention", "needs_attention", "partially_published", "failed", "missed"];
const OTHER_POSTS = ["published", "draft", "scheduled", "in_review"];

async function plantStatuses(client: Db, ws: string, author: string, statuses: string[]) {
  for (const status of statuses) {
    await client.query(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, $3)",
      [ws, author, status],
    );
  }
}

async function plantDue(client: Db, ws: string, author: string, channel: string, dueIn: string) {
  const post = (
    await client.query(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id",
      [ws, author],
    )
  ).rows[0].id as string;
  const version = await seedFrozenVersion(client, ws, post, channel);
  await client.query(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
       frozen_version_id)
     VALUES ($1, $2, $3, 'scheduled', now() + $4::interval, '2099-06-01 09:00', 'UTC', $5)`,
    [ws, post, channel, dueIn, version],
  );
}

interface Counted {
  org: string;
  x: string;
  y: string;
  z: string;
}
// Client x holds every kind of count, client y holds none, and client z is one the caller does not reach.
async function plantCounted(): Promise<Counted> {
  const org = await seedOrganization(fx, user("founder").id);
  const [x, y, z] = [
    await seedWorkspace(fx, org, unique("acl-count-x")),
    await seedWorkspace(fx, org, unique("acl-count-y")),
    await seedWorkspace(fx, org, unique("acl-count-z")),
  ] as [string, string, string];
  const author = user("founder").id;
  await addWorkspaceMember(fx, x, user("approver").id, "approver");
  await addWorkspaceMember(fx, y, user("approver").id, "viewer");
  await addWorkspaceMember(fx, x, user("other").id, "approver");
  await addWorkspaceMember(fx, z, user("other").id, "approver");
  const channels = [
    await seedChannel(fx, x, "connected"),
    ...(await Promise.all(
      ["needs_reconnect", "disconnected", "revoked_by_provider", "disabled"].map((state) =>
        seedChannel(fx, x, state),
      ),
    )),
  ];
  await fx.admin(async (client) => {
    await plantDue(client, x, author, channels[0] as string, "2 days");
    await plantDue(client, x, author, channels[0] as string, "1 day");
    await plantStatuses(client, x, author, [...ATTENTION_POSTS, ...OTHER_POSTS]);
    await plantApproval(client, x, author, user("approver").id);
    await plantApproval(client, x, author, user("approver").id);
    await plantApproval(client, x, author, user("other").id);
  });
  return { org, x, y, z };
}

async function plantUnreachable(c: Counted) {
  const channel = await seedChannel(fx, c.z, "needs_reconnect");
  await fx.admin(async (client) => {
    await plantDue(client, c.z, user("founder").id, channel, "1 hour");
    await plantStatuses(client, c.z, user("founder").id, ATTENTION_POSTS);
    await plantApproval(client, c.z, user("founder").id, user("other").id);
  });
}

describe("the all-clients attention counts", () => {
  it("O-01 counts follow the post status rollup, the reconnect states and the approvals the caller may decide", async () => {
    const c = await plantCounted();
    const answer = await read(user("approver"), base(c.org));
    expect(answer.status).toBe(200);
    const row = (id: string) => answer.body.data?.find((one) => one.workspace_id === id);
    expect(row(c.x)).toMatchObject({ needs_check: 3, failed: 2, approvals_waiting: 2 });
    expect(row(c.x)?.next_post_at).toEqual(expect.any(String));
    expect(row(c.y)).toMatchObject({ needs_check: 0, failed: 0, approvals_waiting: 0 });
    expect(row(c.y)?.next_post_at).toBeNull();
    const owner = await read(user("founder"), base(c.org));
    expect(owner.body.data?.find((one) => one.workspace_id === c.x)).toMatchObject({ reconnect: 3 });
    expect(owner.body.data?.find((one) => one.workspace_id === c.y)).toMatchObject({ reconnect: 0 });
  });

  it("O-01 channel cells are not available for a client where the caller lacks channels.view", async () => {
    const c = await plantCounted();
    const answer = await read(user("approver"), base(c.org));
    for (const id of [c.x, c.y]) {
      const row = answer.body.data?.find((one) => one.workspace_id === id);
      expect([id, row?.reconnect, row?.channel_health]).toEqual([id, null, null]);
    }
  });

  it("a post, a channel or an approval in an unreachable workspace of the same organization changes no count", async () => {
    const c = await plantCounted();
    const before = await read(user("approver"), base(c.org));
    expect(before.status).toBe(200);
    await plantUnreachable(c);
    const after = await read(user("approver"), base(c.org));
    expect(after.body).toEqual(before.body);
    expect(idsOf(after.body.data)).toEqual([c.x, c.y].sort());
  });
});

describe("the all-clients search by client name", () => {
  const search = (org: string, term: string) =>
    read(user("multi"), `${base(org)}?q=${encodeURIComponent(term)}`);

  it("matches only reachable workspaces, and a term equal to an unreachable name returns no row and the same meta", async () => {
    const org = await seedOrganization(fx, user("founder").id);
    const alpha = await seedWorkspace(fx, org, unique("acl-search-alpha"));
    const beta = await seedWorkspace(fx, org, unique("acl-search-beta"));
    const hidden = await seedWorkspace(fx, org, "acl-search-hidden-zeta");
    for (const ws of [alpha, beta]) await addWorkspaceMember(fx, ws, user("multi").id, "viewer");
    const found = await search(org, "SEARCH-ALPHA");
    expect(found.status).toBe(200);
    expect(idsOf(found.body.data)).toEqual([alpha]);
    const none = await search(org, "acl-search-nothing-like-it");
    const guess = await search(org, "acl-search-hidden-zeta");
    expect(guess.status).toBe(200);
    expect(guess.body).toEqual(none.body);
    expect(guess.text).not.toContain(hidden);
    const founder = await read(user("founder"), `${base(org)}?q=acl-search-hidden-zeta`);
    expect(idsOf(founder.body.data)).toEqual([hidden]);
  });

  it("refuses a term over 100 characters with 400 validation_failed", async () => {
    const org = await seedOrganization(fx, user("founder").id);
    for (const ws of [await seedWorkspace(fx, org), await seedWorkspace(fx, org)]) {
      await addWorkspaceMember(fx, ws, user("multi").id, "viewer");
    }
    const fine = await search(org, "x".repeat(100));
    expect(fine.status).toBe(200);
    const long = await search(org, "x".repeat(101));
    expect([long.status, long.body.error?.code]).toEqual([400, "validation_failed"]);
  });
});

async function plantToken(client: Db, ws: string, channel: string, expiresIn: string, digest: string | null) {
  const bytes = Buffer.alloc(16, 1);
  await client.query(
    `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv, ciphertext,
       auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_token_digest)
     VALUES ($1, $2, 1, 'channel_token', 1, 'test-key', $3, $3, $3, $3, $3, $3, now() + $4::interval, $5)`,
    [ws, channel, bytes, expiresIn, digest],
  );
}

describe("the all-clients channel health list", () => {
  it("O-05 lists channels needing reconnect or expiring with their deadline across two workspaces, a disabled channel excluded", async () => {
    const org = await seedOrganization(fx, user("founder").id);
    const [one, two, three] = [
      await seedWorkspace(fx, org),
      await seedWorkspace(fx, org),
      await seedWorkspace(fx, org),
    ] as [string, string, string];
    for (const ws of [one, two]) await addWorkspaceMember(fx, ws, user("multi").id, "admin");
    const channel = (ws: string, state: string) => seedChannel(fx, ws, state);
    const planted = {
      needs: await channel(one, "needs_reconnect"),
      gone: await channel(two, "disconnected"),
      disabled: await channel(one, "disabled"),
      healthy: await channel(two, "connected"),
      expiring: await channel(two, "connected"),
      refreshable: await channel(one, "connected"),
      later: await channel(one, "connected"),
      hidden: await channel(three, "needs_reconnect"),
    };
    await fx.admin(async (client) => {
      await client.query(
        "UPDATE app.channels SET reconnect_deadline = now() + interval '9 days' WHERE id = ANY ($1)",
        [[planted.needs, planted.gone, planted.hidden]],
      );
      await plantToken(client, two, planted.expiring, "3 days", null);
      await plantToken(client, one, planted.refreshable, "3 days", "digest-all-clients-floor");
      await plantToken(client, one, planted.later, "12 days", null);
    });
    const answer = await read(user("multi"), `${base(org)}/channels`);
    expect(answer.status).toBe(200);
    const listed = idsOf(answer.body.data, "channel_id");
    expect(listed).toEqual([planted.needs, planted.gone, planted.expiring].sort());
    const row = answer.body.data?.find((one) => one.channel_id === planted.needs);
    expect(row).toMatchObject({ workspace_id: one, connection_state: "needs_reconnect" });
    expect(row?.reconnect_deadline).toEqual(expect.any(String));
    expect(answer.text).not.toContain(planted.hidden);
    expect(answer.body.meta).toEqual({ next_cursor: null, truncated: false });
  });
});

describe("the all-clients channel health list cap", () => {
  it("O-05 says it is cut short when more than 500 channels wait, and not at exactly 500", async () => {
    const org = await seedOrganization(fx, user("founder").id);
    const [one] = [await seedWorkspace(fx, org), await seedWorkspace(fx, org)] as [string, string];
    const fill = (count: number) =>
      fx.admin((client) =>
        client.query(
          `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
             connection_state)
           SELECT $1, 'fixture-oauth', 'profile', 'acl-wait-' || g, 'acl-wait-' || g, 'needs_reconnect'
           FROM generate_series(1, $2::integer) AS g`,
          [one, count],
        ),
      );
    await fill(500);
    const exact = await read(user("founder"), `${base(org)}/channels`);
    expect(exact.body.meta?.truncated).toBe(false);
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
           connection_state)
         VALUES ($1, 'fixture-oauth', 'profile', 'acl-wait-extra', 'acl-wait-extra', 'needs_reconnect')`,
        [one],
      ),
    );
    const over = await read(user("founder"), `${base(org)}/channels`);
    expect(over.body.meta?.truncated).toBe(true);
  });
});

// 501 connected channels with a token ending in an hour and no refresh token, in one statement.
async function plantManyExpiring(client: Db, ws: string) {
  const bytes = Buffer.alloc(16, 1);
  await client.query(
    `WITH made AS (
       INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state)
       SELECT $1, 'fixture-oauth', 'profile', 'acl-bulk-' || g, 'acl-bulk-' || g, 'connected'
       FROM generate_series(1, 501) AS g RETURNING id)
     INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
       ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_token_digest)
     SELECT $1, id, 1, 'channel_token', 1, 'test-key', $2, $2, $2, $2, $2, $2, now() + interval '1 hour', NULL
     FROM made`,
    [ws, bytes],
  );
}

describe("the all-clients channel health list by role", () => {
  it("O-05 shows no row of a client where the caller lacks channels.view, and such rows never push a visible one out", async () => {
    const org = await seedOrganization(fx, user("founder").id);
    const [barred, viewing, seen] = [
      await seedWorkspace(fx, org),
      await seedWorkspace(fx, org),
      await seedWorkspace(fx, org),
    ] as [string, string, string];
    const who = user("approver").id;
    await addWorkspaceMember(fx, barred, who, "approver");
    await addWorkspaceMember(fx, viewing, who, "viewer");
    await addWorkspaceMember(fx, seen, who, "editor");
    const visible = [
      await seedChannel(fx, seen, "needs_reconnect"),
      await seedChannel(fx, seen, "connected"),
    ];
    const hidden = [
      await seedChannel(fx, barred, "needs_reconnect"),
      await seedChannel(fx, viewing, "needs_reconnect"),
    ];
    await fx.admin(async (client) => {
      await plantToken(client, seen, visible[1] as string, "6 days", null);
      await plantManyExpiring(client, barred);
      await plantManyExpiring(client, viewing);
    });
    const answer = await read(user("approver"), `${base(org)}/channels`);
    expect(answer.status).toBe(200);
    expect(idsOf(answer.body.data, "channel_id")).toEqual([...visible].sort());
    expect(idsOf(answer.body.data, "workspace_id")).toEqual([seen, seen]);
    for (const id of hidden) expect(answer.text).not.toContain(id);
  });
});

describe("the all-clients calendar", () => {
  it("lists the targets of the reachable clients only and narrows by client", async () => {
    const [one, two, three] = agency.clients;
    const planted = new Map<string, string>();
    for (const ws of [one, two, three]) {
      const channel = await seedChannel(fx, ws, "connected");
      planted.set(ws, (await plantTarget(fx, ws, channel, user("founder").id)).variant);
    }
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const variants = async (more = "") => {
      const path = `${base(agency.org)}/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${more}`;
      const answer = await fx.request(path, { headers: { cookie: user("multi").cookie } });
      expect(answer.status).toBe(200);
      const body = (await answer.json()) as { data: { items: { variant_id: string }[] } };
      return body.data.items.map((item) => item.variant_id).sort();
    };
    const all = await variants();
    expect(all).toEqual(expect.arrayContaining([planted.get(one), planted.get(two)]));
    expect(all).not.toContain(planted.get(three));
    const narrowed = await variants(`&clients=${two}`);
    expect(narrowed).toContain(planted.get(two));
    expect(narrowed).not.toContain(planted.get(one));
    expect(await variants(`&clients=${three}`)).toEqual([]);
  });
});
