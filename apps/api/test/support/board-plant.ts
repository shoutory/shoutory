import { createHash, randomUUID } from "node:crypto";
import type { Fixture } from "../integration/auth/harness.js";
import { seedFrozenVersion } from "./ledger-seed.js";

// Posts for the board tests, written as stored facts by the owner of the database: each case names the status of the
// post, the state and last operation of each target, and the approval request that holds it, if any.
export interface BoardTarget {
  readonly channel: string;
  readonly scheduleState?: string;
  readonly opState?: string;
  readonly effect?: string;
}

export interface BoardReview {
  readonly state: string;
  readonly requestedBy: string;
  readonly approver: string;
  readonly steps?: number;
  readonly currentStep?: number;
  /** A fingerprint that matches none, so the request reads as stale. */
  readonly staleFingerprint?: boolean;
  /** A step plan the request view cannot read, so the definer fails with an error of its own. */
  readonly brokenPlan?: boolean;
}

export interface BoardSpec {
  readonly status: string;
  readonly author: string;
  readonly targets: readonly BoardTarget[];
  readonly updatedSecondsAgo?: number;
  readonly review?: BoardReview;
}

export interface BoardPlanted {
  readonly post: string;
  readonly variants: string[];
  readonly request: string | undefined;
}

type Db = Parameters<Parameters<Fixture["admin"]>[0]>[0];

// A workspace holds one active policy, so the posts of a test share it.
export async function plantPolicy(client: Db, ws: string, approver: string): Promise<string> {
  const active = await client.query(
    "SELECT id FROM app.approval_policies WHERE workspace_id = $1 AND active",
    [ws],
  );
  if (active.rows[0]) return active.rows[0].id as string;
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

async function plantOperation(client: Db, ws: string, variant: string, target: BoardTarget, by: string) {
  await client.query(
    `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
       fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at,
       lateness_deadline)
     VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', $4, $5, 1, 'S', $6, $7, 60,
       now(), now(), now() + interval '2 hours')`,
    [ws, variant, target.channel, target.opState, target.effect ?? "none", randomUUID(), by],
  );
}

async function plantRequest(
  client: Db,
  ws: string,
  post: string,
  version: string,
  variants: string[],
  review: BoardReview,
): Promise<string> {
  const policy = await plantPolicy(client, ws, review.approver);
  const steps = Array.from({ length: review.steps ?? 1 }, (_, at) => ({
    step_no: review.brokenPlan ? "first" : at + 1,
    kind: "members",
    min_approvals: 1,
    approvers: [review.approver],
  }));
  const fingerprints: Record<string, string> = {};
  for (const variant of variants) {
    fingerprints[variant] = review.staleFingerprint
      ? createHash("sha256").update(variant).digest("hex")
      : ((
          await client.query("SELECT app.approval_fingerprint_for($1, $2, 'publish', NULL) AS fp", [
            ws,
            variant,
          ])
        ).rows[0].fp as string);
  }
  return (
    await client.query(
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
         state, current_step, variant_fingerprints, requested_by)
       VALUES ($1, $2, $3, 'publish', $4, 1, $5::jsonb, $6, $7, $8::jsonb, $9) RETURNING id`,
      [
        ws,
        post,
        version,
        policy,
        JSON.stringify(steps),
        review.state,
        review.currentStep ?? 1,
        JSON.stringify(fingerprints),
        review.requestedBy,
      ],
    )
  ).rows[0].id as string;
}

export async function plantBoardPost(fx: Fixture, ws: string, spec: BoardSpec): Promise<BoardPlanted> {
  return fx.admin(async (client) => {
    await client.query("BEGIN");
    try {
      return await plantIn(client, ws, spec);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

async function plantIn(client: Db, ws: string, spec: BoardSpec): Promise<BoardPlanted> {
  await client.query("SET LOCAL session_replication_role = replica");
  const post = (
    await client.query(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, updated_at)
       VALUES ($1, 'user', $2, $3, now() - make_interval(secs => $4::float8)) RETURNING id`,
      [ws, spec.author, spec.status, spec.updatedSecondsAgo ?? 0],
    )
  ).rows[0].id as string;
  const first = spec.targets[0];
  const version = await seedFrozenVersion(client, ws, post, first?.channel ?? randomUUID());
  await client.query("UPDATE app.posts SET current_version_id = $3 WHERE workspace_id = $1 AND id = $2", [
    ws,
    post,
    version,
  ]);
  const variants: string[] = [];
  for (const target of spec.targets) {
    const state = target.scheduleState ?? "draft";
    const variant = (
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due,
           due_tz, frozen_version_id, published_at)
         VALUES ($1, $2, $3, $4::text, now() + interval '1 day', '2099-06-01 09:00', 'UTC',
           CASE WHEN $4::text = 'draft' THEN NULL ELSE $5::uuid END,
           CASE WHEN $4::text = 'settled' THEN now() END) RETURNING id`,
        [ws, post, target.channel, state, version],
      )
    ).rows[0].id as string;
    variants.push(variant);
    if (target.opState) await plantOperation(client, ws, variant, target, spec.author);
  }
  const request = spec.review
    ? await plantRequest(client, ws, post, version, variants, spec.review)
    : undefined;
  await client.query("COMMIT");
  return { post, variants, request };
}

/** Many drafts in one statement, newest first by one second each; answers their ids in that order. */
export async function plantDrafts(
  fx: Fixture,
  ws: string,
  channel: string,
  author: string,
  count: number,
  status = "draft",
): Promise<string[]> {
  return fx.admin(async (client) => {
    const made = await client.query(
      `WITH p AS (
         INSERT INTO app.posts (workspace_id, author_kind, author_id, status, updated_at)
         SELECT $1, 'user', $2, $5, now() - make_interval(secs => n) FROM generate_series(1, $4::int) AS n
         RETURNING id, updated_at),
       v AS (
         INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state)
         SELECT $1, p.id, $3, 'draft' FROM p RETURNING post_id)
       SELECT p.id FROM p JOIN v ON v.post_id = p.id ORDER BY p.updated_at DESC, p.id DESC`,
      [ws, author, channel, count, status],
    );
    return made.rows.map((row) => row.id as string);
  });
}
