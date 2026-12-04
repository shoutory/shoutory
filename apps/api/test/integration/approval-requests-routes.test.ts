import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

// The routes that act on an approval request without an external effect (Owner override, withdraw) carry no
// Idempotency-Key and answer a resend by state; the override needs a fresh step-up.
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

beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "areq-org");
  orgId = await seedOrganization(fx, founder.id);
  for (const seat of SEATS) users[seat] = await signedUser(fx, `areq-${seat}`);
}, 60_000);
afterAll(() => fx.close());

const setStepUp = (stale: boolean) =>
  fx.admin((client) =>
    client.query(
      "UPDATE app.session_step_ups SET at = clock_timestamp() - ($1::boolean::int * interval '11 minutes')",
      [stale],
    ),
  );

interface Planted {
  ws: string;
  post: string;
  variant: string;
  request: string;
}
type Db = Parameters<Parameters<Fixture["admin"]>[0]>[0];
async function plantPolicy(client: Db, ws: string): Promise<string> {
  const policy = (
    await client.query(
      "INSERT INTO app.approval_policies (workspace_id, allow_owner_override) VALUES ($1, true) RETURNING id",
      [ws],
    )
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

// A covered post by the editor: a policy that allows the override, a variant in the given state and an open request.
async function plant(state: "needs_approval" | "scheduled"): Promise<Planted> {
  const ws = await seedWorkspace(fx, orgId);
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  const channel = await seedChannel(fx, ws, "connected", unique("areq-channel"), "fixture");
  return fx.admin(async (client) => {
    const policy = await plantPolicy(client, ws);
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, $3) RETURNING id",
        [ws, user("editor").id, state === "scheduled" ? "scheduled" : "in_review"],
      )
    ).rows[0].id as string;
    const version = await seedFrozenVersion(client, ws, post, channel);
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

const send = (who: User, path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fx.request(path, { method: "POST", headers: { cookie: who.cookie, ...headers }, body });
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

describe("the Owner override and withdraw routes", () => {
  it("need step-up for the override, carry no Idempotency-Key and answer a resend with 409", async () => {
    const p = await plant("needs_approval");
    await setStepUp(true);
    const stale = await send(user("owner"), `${base(p)}/override`, {
      reason: "the client approved by phone",
    });
    expect((await reasonOf(stale))[1]).toBe("step_up_required");
    expect([await stateOf(p.request), await grantCount(p.ws)]).toEqual(["open", 0]);

    await setStepUp(false);
    const done = await send(user("owner"), `${base(p)}/override`, { reason: "the client approved by phone" });
    expect(done.status).toBe(200);
    expect(await grantCount(p.ws)).toBe(1);
    const resent = await send(user("owner"), `${base(p)}/override`, {
      reason: "the client approved by phone",
    });
    expect(await reasonOf(resent)).toEqual([409, "conflict", "request_not_open"]);
    expect(await grantCount(p.ws)).toBe(1);

    const q = await plant("needs_approval");
    const withdrawn = await send(user("editor"), `${base(q)}/withdraw`);
    expect(withdrawn.status).toBe(200);
    expect(await stateOf(q.request)).toBe("withdrawn");
    const again = await send(user("editor"), `${base(q)}/withdraw`);
    expect(await reasonOf(again)).toEqual([409, "conflict", "request_not_open"]);
  });
});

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
