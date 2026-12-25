import { randomUUID } from "node:crypto";
import type { Client } from "pg";

// Posts and their ledger rows written as stored facts, so that a case can name exactly the history it needs. The
// session runs as a replica: no guard and no foreign key runs, and every time is the one given.
type Admin = Pick<Client, "query">;

export async function planting(admin: Admin, run: () => Promise<void>): Promise<void> {
  await admin.query("BEGIN");
  await admin.query("SET LOCAL session_replication_role = replica");
  await run();
  await admin.query("COMMIT");
}

const idOf = async (admin: Admin, sql: string, params: unknown[]): Promise<string> =>
  (await admin.query(sql, params)).rows[0].id as string;

export interface Space {
  readonly org: string;
  readonly workspace: string;
  readonly channel: string;
  readonly author: string;
}

export interface SpaceSpec {
  readonly provider?: string;
  readonly connection?: string;
}

/** An organization, a workspace and one channel, each named after `name`. */
export async function plantSpace(admin: Admin, name: string, spec: SpaceSpec = {}): Promise<Space> {
  const org = await idOf(
    admin,
    "INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'team') RETURNING id",
    [`${name}-organization`],
  );
  const workspace = await idOf(
    admin,
    "INSERT INTO app.workspaces (organization_id, name, slug) VALUES ($1, $2, $2) RETURNING id",
    [org, `${name}-workspace`],
  );
  const channel = await plantChannel(admin, workspace, name, spec);
  return { org, workspace, channel, author: randomUUID() };
}

export const plantChannel = (admin: Admin, workspace: string, name: string, spec: SpaceSpec = {}) =>
  idOf(
    admin,
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1, $2, 'profile', $3, $4, $5) RETURNING id`,
    [
      workspace,
      spec.provider ?? "fixture",
      `${name}-account`,
      `${name}-channel`,
      spec.connection ?? "connected",
    ],
  );

export interface Attempt {
  readonly at: Date;
  /** When the provider was asked to publish; null for an attempt that never got that far. */
  readonly effectAt?: Date | null;
  readonly error?: string;
}

export interface Operation {
  readonly state?: string;
  readonly kind?: string;
  readonly part?: number;
  readonly due?: Date;
  readonly settled?: Date | null;
  readonly approval?: string;
  readonly attempts?: readonly Attempt[];
  readonly resolutions?: readonly { readonly kind: string; readonly at: Date }[];
  /** Columns of the operation this list has no name for: a lease, a next check, a reason. */
  readonly more?: Readonly<Record<string, unknown>>;
}

export interface Target {
  readonly text?: string;
  readonly origin?: string;
  readonly schedule?: string;
  readonly due?: Date | null;
  readonly operations?: readonly Operation[];
  readonly channel?: string;
  /** Columns of the target this list has no name for: a hold. */
  readonly more?: Readonly<Record<string, unknown>>;
}

export interface Planted {
  readonly post: string;
  readonly variant: string;
  readonly operations: readonly string[];
}

const anHourAgo = () => new Date(Date.now() - 3_600_000);
const ENDED = ["published", "failed", "cancelled", "missed", "superseded_after_unknown_outcome"];

async function plantOperation(
  admin: Admin,
  space: Space,
  at: { readonly variant: string; readonly channel: string; readonly due: Date },
  operation: Operation,
): Promise<string> {
  const state = operation.state ?? "published";
  const due = operation.due ?? at.due;
  const columns: Record<string, unknown> = {
    workspace_id: space.workspace,
    variant_id: at.variant,
    channel_id: at.channel,
    kind: operation.kind ?? "publish",
    part_index: operation.part ?? 0,
    state,
    effect: state === "published" ? "confirmed" : "none",
    fencing_token: 1,
    last_actor: "S",
    due_at: due,
    lateness_deadline: new Date(due.getTime() + 7_200_000),
    idempotency_marker: randomUUID(),
    requested_by: space.author,
    approval_grant_id: operation.approval ?? null,
    settled_at: operation.settled === undefined ? (ENDED.includes(state) ? due : null) : operation.settled,
    ...operation.more,
  };
  const names = Object.keys(columns);
  const id = await idOf(
    admin,
    `INSERT INTO app.operations (${names.join(", ")}, provider_id, queue)
     SELECT ${names.map((_, index) => `$${index + 1}`).join(", ")}, c.provider_id, 'publish.' || c.provider_id
       FROM app.channels AS c WHERE c.id = $3 RETURNING id`,
    Object.values(columns),
  );
  for (const [index, attempt] of (operation.attempts ?? []).entries())
    await admin.query(
      `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, started_at,
         effect_started_at, finished_at, error_class, effect)
       VALUES ($1, $2, $3, 'commit', 1, $4, $5, $4, $6, 'none')`,
      [space.workspace, id, index + 1, attempt.at, attempt.effectAt ?? null, attempt.error ?? null],
    );
  for (const resolution of operation.resolutions ?? [])
    await admin.query(
      "INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor, created_at) VALUES ($1, $2, $3, $4, $5)",
      [space.workspace, id, resolution.kind, space.author, resolution.at],
    );
  return id;
}

/** One post with one target in the space, settled and published once unless the spec says otherwise. */
export async function plantTarget(admin: Admin, space: Space, target: Target = {}): Promise<Planted> {
  const channel = target.channel ?? space.channel;
  const due = target.due === undefined ? anHourAgo() : target.due;
  const post = await idOf(
    admin,
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin)
     VALUES ($1, 'user', $2, 'published', $3) RETURNING id`,
    [space.workspace, space.author, target.origin ?? "ui"],
  );
  const columns: Record<string, unknown> = {
    workspace_id: space.workspace,
    post_id: post,
    channel_id: channel,
    schedule_state: target.schedule ?? "settled",
    text: target.text ?? "",
    due_at: due,
    ...target.more,
  };
  const names = Object.keys(columns);
  const variant = await idOf(
    admin,
    `INSERT INTO app.post_variants (${names.join(", ")})
     VALUES (${names.map((_, index) => `$${index + 1}`).join(", ")}) RETURNING id`,
    Object.values(columns),
  );
  const operations: string[] = [];
  const at = { variant, channel, due: due ?? anHourAgo() };
  for (const operation of target.operations ?? [{}])
    operations.push(await plantOperation(admin, space, at, operation));
  return { post, variant, operations };
}
