import type { Client } from "pg";
import { afterAll, beforeAll, inject } from "vitest";
import { withSystem } from "../../src/context/with-system.js";
import { withTenant } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { plantUser } from "./clients-seed.js";
import {
  type Operation,
  plantChannel,
  planting,
  plantSpace,
  plantTarget,
  type Space,
  type Target,
} from "./outcome-seed.js";

export interface Outcomes {
  published: number;
  partly_published: number;
  failed: number;
  missed: number;
  recorded: number;
  success_rate: number | null;
}

export interface Figures {
  posts: Outcomes;
  has_endings: boolean;
  by_network: (Outcomes & { provider_id: string })[];
  by_origin: (Outcomes & { origin: string })[];
  by_day: { day: string; published: number; failed: number }[] | null;
  organizations: { active: number; idle: number };
  people: { total: number; new: number | null };
  workspaces: { total: number; new: number | null };
  channels: { total: number; new: number | null };
  channels_to_reconnect: number;
  scheduled: number;
  files: number;
  stored_bytes: number;
  first_post: { organizations: number; median_seconds: number | null };
}

/** A database of its own with an instance admin, for figures that count everything in it. */
export function platformDb() {
  const env = readTestEnv();
  let db: TestDatabase;
  let operator = "";
  const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    operator = await admin(async (client) => {
      const user = await plantUser(client, "platform-operator");
      await client.query(`UPDATE auth."user" SET created_at = now() - interval '100 days' WHERE id = $1`, [
        user,
      ]);
      await client.query("INSERT INTO app.instance_admins (user_id, granted_by) VALUES ($1, $1)", [user]);
      return user;
    });
  });
  afterAll(() => db.drop());

  const rows = <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    admin(async (client) => (await client.query(sql, params)).rows as R[]);
  const figures = (days: number | null, now = new Date()) =>
    withTenant(db.pool("app"), { principalKind: "user", principalId: operator }, async (tx) => {
      const found = await tx.query<{ figures: Figures }>("SELECT app.platform_figures($1, $2) AS figures", [
        now,
        days,
      ]);
      return (found.rows[0] as { figures: Figures }).figures;
    });
  const plant = <T>(run: (client: Client) => Promise<T>): Promise<T> =>
    admin(async (client) => {
      let made: T | undefined;
      await planting(client, async () => {
        made = await run(client);
      });
      return made as T;
    });
  // One batch of a purge, in a transaction of its own, as the purge job does it.
  const purge = (kind: "workspace" | "organization", id: string, limit = 2) =>
    withSystem(db.pool("worker"), "purge", async (tx) => {
      const done = await tx.query<{ outcome: string }>(`SELECT app.purge_${kind}($1, now(), $2) AS outcome`, [
        id,
        limit,
      ]);
      return done.rows[0]?.outcome;
    });
  return {
    admin,
    rows,
    figures,
    plant,
    purge,
    pool: (name: "app" | "worker") => db.pool(name),
    operator: () => operator,
  };
}

export type PlatformDb = ReturnType<typeof platformDb>;

export const askDeletion = (db: PlatformDb, workspace: string) =>
  db.rows(
    `UPDATE app.workspaces SET deletion_requested_at = now() - interval '31 days',
       archived_at = now() - interval '31 days' WHERE id = $1`,
    [workspace],
  );

const sent = () => new Date(Date.now() - 3_600_000);
const ending = (state: string, part = 0): Operation => ({ state, part, settled: sent() });

/** One target of each outcome: published twice, partly published, failed, missed and recorded once. */
export const EVERY_OUTCOME: readonly Target[] = [
  {},
  { origin: "mcp" },
  { operations: [{}, ending("failed", 1)] },
  { operations: [ending("failed")] },
  { operations: [ending("missed")] },
  { operations: [{ resolutions: [{ kind: "attest_published", at: sent() }] }] },
];

/** A channel credential that another process is still ending. */
export const plantRevoking = (client: Client, space: Space) =>
  client.query(
    `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
       ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, state, revoking_since)
     VALUES ($1, $2, 1, 'channel_token', 1, 'key-1', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00', 'revoking', now())`,
    [space.workspace, space.channel],
  );

const PEOPLE = `INSERT INTO auth."user" (id, name, email, email_verified, created_at)
  VALUES (uuidv7(), $1, $1 || '@example.test', $2, now() - $3::interval) RETURNING id`;

async function seedPeople(client: Client, space: Space): Promise<void> {
  const person = async (name: string, verified: boolean, age: string) =>
    (await client.query(PEOPLE, [name, verified, age])).rows[0].id as string;
  await person("platform-fresh", true, "0 days");
  await person("platform-twenty", true, "20 days");
  // Neither verified nor a member of anything: not a person of the platform.
  await person("platform-stranger", false, "0 days");
  const member = await person("platform-member", false, "0 days");
  await client.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     SELECT $1, $2, r.id FROM app.roles AS r WHERE r.workspace_id IS NULL AND r.key = 'owner'`,
    [space.workspace, member],
  );
  const billed = await person("platform-billing", false, "0 days");
  await client.query(
    "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'billing')",
    [space.org, billed],
  );
}

async function seedFiles(client: Client, space: Space): Promise<void> {
  const file = async (name: string, state: string, bytes: number | null) =>
    (
      await client.query(
        `INSERT INTO app.media_assets (workspace_id, object_key, file_name, byte_size, sha256, state, source, created_by)
         VALUES ($1, $2, $3, $4, CASE WHEN $4::bigint IS NOT NULL THEN decode(repeat('00', 32), 'hex') END, $5,
           'upload', $6) RETURNING id`,
        [space.workspace, `ws/${space.workspace}/${name}`, name, bytes, state, space.author],
      )
    ).rows[0].id as string;
  const ready = await file("platform-ready", "ready", 1000);
  await file("platform-rejected", "rejected", 7);
  const pending = await file("platform-pending", "pending_upload", null);
  await client.query(
    `INSERT INTO app.media_uploads (workspace_id, media_id, expires_at, declared_size)
     VALUES ($1, $2, now() + interval '1 hour', 500)`,
    [space.workspace, pending],
  );
  await client.query(
    `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, byte_size, sha256)
     VALUES ($1, $2, 'thumbnail', $3, 'ready', 100, decode(repeat('00', 32), 'hex'))`,
    [space.workspace, ready, `ws/${space.workspace}/derived`],
  );
}

async function seedScheduled(client: Client, space: Space): Promise<void> {
  const waits = (due: Date) => plantTarget(client, space, { schedule: "scheduled", due, operations: [] });
  const tomorrow = new Date(Date.now() + 86_400_000);
  await waits(tomorrow);
  await waits(new Date(Date.now() - 86_400_000));
  const deleted = await waits(tomorrow);
  await client.query("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [deleted.post]);
}

// An organization made an hour before the network confirmed its first post.
async function seedFirstPost(client: Client, space: Space): Promise<void> {
  const post = await plantTarget(client, space);
  await client.query(
    `INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, source, observed_at)
     VALUES ($1, $2, 'verified', 'read_back', 'post', 'adapter', now() + interval '1 hour')`,
    [space.workspace, post.operations[0]],
  );
}

/** Three organizations: one that published, one that only failed, one with no workspace. */
export async function seedPlatform(client: Client): Promise<void> {
  await planting(client, async () => {
    const active = await plantSpace(client, "platform-active");
    for (const connection of ["needs_reconnect", "disconnected", "pending_confirmation"])
      await plantChannel(client, active.workspace, connection, { connection });
    await seedPeople(client, active);
    await seedFiles(client, active);
    await seedScheduled(client, active);
    await seedFirstPost(client, active);
    const old = await plantSpace(client, "platform-old");
    // Forty days old by the time its id carries, as are its channel and no other.
    await client.query("DELETE FROM app.channels WHERE id = $1", [old.channel]);
    const workspace = (
      await client.query(
        `UPDATE app.workspaces SET id = uuidv7('-40 days'::interval) WHERE id = $1 RETURNING id`,
        [old.workspace],
      )
    ).rows[0].id as string;
    const channel = (
      await client.query(
        `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name,
           connection_state)
         VALUES (uuidv7('-40 days'::interval), $1, 'fixture', 'profile', 'old-account', 'old-channel',
           'revoked_by_provider') RETURNING id`,
        [workspace],
      )
    ).rows[0].id as string;
    await plantTarget(client, { ...old, workspace, channel }, { operations: [ending("failed")] });
    await client.query(
      "INSERT INTO app.organizations (name, slug, type) VALUES ('platform-empty', 'platform-empty', 'team')",
    );
  });
}

/** A space of its own holding the given targets, its purge due. */
export async function plantDue(db: PlatformDb, name: string, targets: readonly Target[]): Promise<Space> {
  const space = await db.plant(async (client) => {
    const made = await plantSpace(client, name);
    for (const target of targets) await plantTarget(client, made, target);
    return made;
  });
  await askDeletion(db, space.workspace);
  return space;
}
