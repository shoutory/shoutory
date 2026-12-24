import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeInstanceAdmin } from "../../support/instance-admin.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../../support/tenancy.js";
import { type Fixture, startFixture } from "./harness.js";

let fx: Fixture;
let founder: { id: string; cookie: string };
let organization: string;
beforeAll(async () => {
  fx = await startFixture();
  founder = await signedUser(fx, "approver-founder");
  await fx.admin((client) => makeInstanceAdmin(client, founder.id));
  organization = await seedOrganization(fx, founder.id);
}, 60_000);
afterAll(() => fx.close());

const rows = (sql: string, params: unknown[] = []) =>
  fx.admin(async (client) => (await client.query(sql, params)).rows as Record<string, unknown>[]);

// A workspace with a two-channel post of the founder that waits for one named approver.
async function waitingFor(approver: string): Promise<string> {
  const ws = await seedWorkspace(fx, organization);
  await addWorkspaceMember(fx, ws, founder.id, "owner");
  await addWorkspaceMember(fx, ws, approver, "approver");
  const channels = [await seedChannel(fx, ws), await seedChannel(fx, ws)];
  const id = async (sql: string, params: unknown[]) =>
    String((await rows(`${sql} RETURNING id`, params))[0]?.id);
  const policy = await id("INSERT INTO app.approval_policies (workspace_id) VALUES ($1)", [ws]);
  const step = await id(
    `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
     VALUES ($1, $2, 1, 'members', 1)`,
    [ws, policy],
  );
  await rows("INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)", [
    ws,
    step,
    approver,
  ]);
  const post = await id(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'in_review')",
    [ws, founder.id],
  );
  const version = await id(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 1, 'scheduled', '{}'::jsonb, decode(repeat('ab', 32), 'hex'), $3)`,
    [ws, post, founder.id],
  );
  const fingerprints: Record<string, string> = {};
  for (const channel of channels) {
    const variant = await id(
      "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state) VALUES ($1, $2, $3, 'needs_approval')",
      [ws, post, channel],
    );
    fingerprints[variant] = "waiting";
  }
  const plan = [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [approver] }];
  return id(
    `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
       variant_fingerprints, requested_by)
     VALUES ($1, $2, $3, 'publish', $4, 1, $5::jsonb, $6::jsonb, $7)`,
    [ws, post, version, policy, JSON.stringify(plan), JSON.stringify(fingerprints), founder.id],
  );
}

describe("suspending the only approver (floor)", () => {
  it("ends their open requests in every workspace as if they had left", async () => {
    const approver = await signedUser(fx, "approver-gone");
    const requests = [await waitingFor(approver.id), await waitingFor(approver.id)];

    const answer = await fx.request(`/api/v1/admin/users/${approver.id}/suspension`, {
      method: "POST",
      headers: { cookie: founder.cookie, "Idempotency-Key": `suspend-${randomUUID()}` },
      body: { suspended: true },
    });

    expect(answer.status).toBe(200);
    const states = await rows("SELECT state FROM app.approval_requests WHERE id = ANY ($1::uuid[])", [
      requests,
    ]);
    expect(states.map((row) => row.state)).toEqual(["no_eligible_approver", "no_eligible_approver"]);
  });
});
