import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { asUser, OA, U } from "./members-seed.js";

// Plants what an approval test needs by plain SQL as the superuser, so no feature code is involved: a workspace with
// the members of the seed, a policy, posts with their frozen version, a request and its grants.
const ROLE = (key: string) =>
  `(SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = '${key}')`;

export const seat = (user: string, workspace: string): TenantCtx => ({
  ...asUser(user),
  organizationId: OA,
  workspaceIds: [workspace],
  writeWorkspaceId: workspace,
});

// The one place a test marks a member "needs approval". The column is added here while the baseline has none, so a
// test of behaviour fails on the behaviour and not on a missing column.
export async function markNeedsApproval(admin: Client, ws: string, ...users: string[]): Promise<void> {
  await admin.query(
    "UPDATE app.workspace_members SET needs_approval = true WHERE workspace_id = $1 AND user_id = ANY ($2::uuid[])",
    [ws, users],
  );
}

// The one place a database test marks a post "approval asked".
export async function markAsked(admin: Client, post: string, by: string): Promise<void> {
  await admin.query("UPDATE app.posts SET approval_asked_by = $2 WHERE id = $1", [post, by]);
}

// Who asked for approval of the post.
export async function askerOf(admin: Client, post: string): Promise<string | null> {
  const found = await admin.query("SELECT approval_asked_by AS by FROM app.posts WHERE id = $1", [post]);
  return (found.rows[0]?.by as string | null | undefined) ?? null;
}

// Turns a planted post into one the agent with this key wrote.
export async function makeAgentPost(admin: Client, post: string, key: string, origin = "api"): Promise<void> {
  await admin.query(
    `UPDATE app.posts SET author_kind = 'service', author_id = $2, origin_principal = $2, origin = $3
     WHERE id = $1`,
    [post, key, origin],
  );
}

// A workspace of its own for each test, so an admission run never meets another test's targets.
export async function freshWorkspace(admin: Client): Promise<string> {
  const ws = randomUUID();
  await admin.query("INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)", [
    ws,
    OA,
    `approval-${ws}`,
  ]);
  const members: [string, string][] = [
    [U.owner, "owner"],
    [U.admin, "admin"],
    [U.editor, "editor"],
    [U.approver, "approver"],
    [U.viewer, "viewer"],
  ];
  for (const [user, role] of members) {
    await admin.query(
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, ${ROLE(role)})`,
      [ws, user],
    );
  }
  return ws;
}

export async function plantChannel(admin: Client, ws: string, provider = "approval-floor"): Promise<string> {
  const account = randomUUID();
  return (
    await admin.query(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, $2, 'profile', $3, $3, 'connected') RETURNING id`,
      [ws, provider, account],
    )
  ).rows[0].id as string;
}

export interface Step {
  step_no: number;
  kind: "members" | "role";
  min_approvals: number;
  approvers?: string[];
  role_key?: string;
}

export async function plantPolicy(
  admin: Client,
  ws: string,
  o: { steps?: Step[] | undefined; deletes?: boolean | undefined } = {},
): Promise<{ policy: string; plan: Step[] }> {
  const plan = o.steps ?? [
    { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver, U.admin] },
  ];
  const policy = (
    await admin.query(
      "INSERT INTO app.approval_policies (workspace_id, deletes_need_approval) VALUES ($1, $2) RETURNING id",
      [ws, o.deletes ?? true],
    )
  ).rows[0].id as string;
  for (const step of plan) {
    const made = (
      await admin.query(
        `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, role_key, min_approvals)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [ws, policy, step.step_no, step.kind, step.role_key ?? null, step.min_approvals],
      )
    ).rows[0].id as string;
    for (const user of step.approvers ?? []) {
      await admin.query(
        "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
        [ws, made, user],
      );
    }
  }
  return { policy, plan };
}

// Puts an approval policy on a workspace the test file shares with other tests, and takes it off again.
// Nobody is covered until marked, so a fixture that expects a wait names who needs approval.
export async function coverWorkspace(admin: Client, ws: string, ...marked: string[]): Promise<void> {
  await plantPolicy(admin, ws);
  await markNeedsApproval(admin, ws, ...marked);
}
export async function uncoverWorkspace(admin: Client, ws: string): Promise<void> {
  await admin.query("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [ws]);
  await admin.query("UPDATE app.workspace_members SET needs_approval = false WHERE workspace_id = $1", [ws]);
}

export interface Planted {
  post: string;
  version: string;
  variants: string[];
  channels: string[];
}

export async function plantVersion(
  admin: Client,
  ws: string,
  post: string,
  versionNo: number,
  createdBy: string,
): Promise<string> {
  const snapshot = {
    version: 1,
    draft: { variants: [] },
    resolved: { variants: [] },
    media: {},
    manifestDigest: {},
  };
  return (
    await admin.query(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, $3, 'scheduled', $4::jsonb, $5, $6) RETURNING id`,
      [
        ws,
        post,
        versionNo,
        JSON.stringify(snapshot),
        createHash("sha256").update(`${post}-${versionNo}`).digest(),
        createdBy,
      ],
    )
  ).rows[0].id as string;
}

export interface PlantPost {
  author?: string | undefined;
  editedBy?: string | undefined;
  channels?: string[];
  state?: "draft" | "needs_approval" | "scheduled";
  dueInSeconds?: number;
}

export async function plantPost(admin: Client, ws: string, o: PlantPost = {}): Promise<Planted> {
  const author = o.author ?? U.editor;
  const channels = o.channels ?? [await plantChannel(admin, ws)];
  const state = o.state ?? "needs_approval";
  const post = (
    await admin.query(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
       VALUES ($1, 'user', $2, $3) RETURNING id`,
      [ws, author, state === "draft" ? "draft" : state === "scheduled" ? "scheduled" : "in_review"],
    )
  ).rows[0].id as string;
  const version = await plantVersion(admin, ws, post, 1, o.editedBy ?? author);
  await admin.query("UPDATE app.posts SET current_version_id = $3 WHERE workspace_id = $1 AND id = $2", [
    ws,
    post,
    version,
  ]);
  const variants: string[] = [];
  for (const channel of channels) {
    const frozen = state === "draft" ? null : version;
    variants.push(
      (
        await admin.query(
          `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, local_due, due_tz, due_at,
             frozen_version_id)
           VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5::float8), 'UTC',
             now() + make_interval(secs => $5::float8), $6) RETURNING id`,
          [ws, post, channel, state, o.dueInSeconds ?? 86_400, frozen],
        )
      ).rows[0].id as string,
    );
  }
  return { post, version, variants, channels };
}

export async function fingerprintOf(
  admin: Client,
  ws: string,
  variant: string,
  kind = "publish",
): Promise<string> {
  return (
    await admin.query("SELECT app.approval_fingerprint_for($1, $2, $3, NULL) AS fp", [ws, variant, kind])
  ).rows[0].fp as string;
}

// An operation of a target as admission left it, written past the foreign keys and triggers as the superuser.
export async function plantOperation(
  admin: Client,
  ws: string,
  o: { variant: string; channel: string; state: string; grant?: string | undefined },
): Promise<string> {
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    const made = await admin.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, approval_grant_id)
       VALUES ($1, $2, $3, 'approval-floor', 'publish.approval-floor', 'publish', $4, 'none', 1, 'S', now(),
         now() + interval '2 hours', $5, $6, $7) RETURNING id`,
      [ws, o.variant, o.channel, o.state, `approval-${randomUUID()}`, U.editor, o.grant ?? null],
    );
    await admin.query("COMMIT");
    return made.rows[0].id as string;
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

export interface PlantRequest {
  planted: Planted;
  policy: string;
  plan: Step[];
  state?: string;
  kind?: string;
  requestedBy?: string;
  cycle?: number;
}

export async function plantRequest(admin: Client, ws: string, o: PlantRequest): Promise<string> {
  const kind = o.kind ?? "publish";
  const fingerprints: Record<string, string> = {};
  // A budget request stands for the publish it holds, so it carries the publish fingerprint.
  for (const variant of o.planted.variants)
    fingerprints[variant] = await fingerprintOf(admin, ws, variant, kind === "budget" ? "publish" : kind);
  return (
    await admin.query(
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
         state, cycle, variant_fingerprints, requested_by)
       VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7, $8, $9::jsonb, $10) RETURNING id`,
      [
        ws,
        o.planted.post,
        o.planted.version,
        kind,
        o.policy,
        JSON.stringify(o.plan),
        o.state ?? "open",
        o.cycle ?? 0,
        JSON.stringify(fingerprints),
        o.requestedBy ?? U.editor,
      ],
    )
  ).rows[0].id as string;
}

export async function plantGrant(
  admin: Client,
  ws: string,
  o: { request: string; variant: string; kind?: string; fingerprint?: string | undefined },
): Promise<string> {
  const kind = o.kind ?? "publish";
  const fingerprint = o.fingerprint ?? (await fingerprintOf(admin, ws, o.variant, kind));
  return (
    await admin.query(
      `INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
       VALUES ($1, $2, $3, $4, $5, 'digest-approval-floor') RETURNING id`,
      [ws, o.variant, o.request, kind, fingerprint],
    )
  ).rows[0].id as string;
}
