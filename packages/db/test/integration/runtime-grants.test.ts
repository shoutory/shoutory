import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

// Column privileges are read as well: a column grant on a key column would let the app role move a row between tenants.
const RUNTIME_ROLES = ["shoutory_app", "shoutory_worker", "shoutory_auth", "shoutory_readonly"];
const CEILING: Record<string, string[]> = {
  W: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  O: ["SELECT"],
  U: ["SELECT"],
  none: [],
};
const READ = ["SELECT"];

const EXACT: Record<string, Record<string, string[]>> = {
  schema_migrations: { shoutory_app: READ, shoutory_worker: READ },
  user_profiles: { shoutory_app: READ, shoutory_worker: READ },
  session_step_ups: { shoutory_app: READ, shoutory_worker: READ },
  rate_buckets: {},
  instance_admins: {},
  definer_purposes: {},
  instance_settings: {},
  restore_state: {},
  feature_flags: {},
  feature_flag_overrides: {},
  email_outbox: {},
  organizations: { shoutory_app: READ },
  organization_members: { shoutory_app: READ },
  workspaces: { shoutory_app: READ },
  workspace_members: { shoutory_app: READ },
  invitations: {},
  roles: { shoutory_app: READ },
  audit_logs: { shoutory_app: READ },
  audit_heads: {},
  data_export_jobs: { shoutory_app: READ },
  erasure_requests: {},
  erasure_ledger: {},
  tenant_data_catalog: {},
  channels: { shoutory_app: READ },
  channel_capability_snapshots: { shoutory_app: READ },
  sync_cursors: { shoutory_app: READ },
  provider_apps: {},
  provider_instance_apps: {},
  channel_credentials: {},
  workspace_key_salts: {},
  oauth_flows: {},
  connect_challenges: {},
  bot_claims: {},
  media_assets: { shoutory_app: READ, shoutory_worker: READ },
  media_uploads: { shoutory_app: READ, shoutory_worker: READ },
  media_derivatives: { shoutory_app: READ, shoutory_worker: READ },
  media_upload_links: {},
  posts: { shoutory_app: READ, shoutory_worker: READ },
  post_versions: { shoutory_app: READ, shoutory_worker: READ },
  post_variants: { shoutory_app: READ, shoutory_worker: READ },
  post_media: { shoutory_app: READ, shoutory_worker: READ },
  queues: { shoutory_app: READ, shoutory_worker: READ },
  queue_channels: { shoutory_app: READ, shoutory_worker: READ },
  queue_slots: { shoutory_app: READ, shoutory_worker: READ },
  queue_slot_claims: { shoutory_app: READ, shoutory_worker: READ },
  workspace_notes: { shoutory_app: READ },
  brand_kits: { shoutory_app: READ },
  recurrence_rules: { shoutory_app: READ, shoutory_worker: READ },
  labels: { shoutory_app: READ, shoutory_worker: READ },
  campaigns: { shoutory_app: READ, shoutory_worker: READ },
  post_labels: { shoutory_app: READ, shoutory_worker: READ },
  import_jobs: { shoutory_app: READ },
  import_rows: { shoutory_app: READ },
  // The app role reads the columns of COLUMN_GRANTS, never the claim token; the worker reads through the definers.
  rss_feeds: { shoutory_worker: READ },
  rss_feed_channels: { shoutory_app: READ, shoutory_worker: READ },
  rss_items: { shoutory_app: READ, shoutory_worker: READ },
  // The worker reads a pool only through the definer that pages them.
  evergreen_pools: { shoutory_app: READ },
  evergreen_items: { shoutory_app: READ },
  approval_policies: { shoutory_app: READ },
  approval_policy_steps: { shoutory_app: READ },
  approval_step_approvers: { shoutory_app: READ },
  approval_requests: { shoutory_app: READ },
  approval_decisions: { shoutory_app: READ },
  approval_grants: { shoutory_app: READ },
  content_comments: { shoutory_app: READ },
  portal_contacts: { shoutory_app: READ },
  portal_contact_identities: { shoutory_app: READ },
  approval_step_portal_contacts: { shoutory_app: READ },
  client_review_items: { shoutory_app: READ },
  portal_decision_ips: {},
  share_link_items: { shoutory_app: READ },
  share_link_connect: { shoutory_app: READ },
  snippets: { shoutory_app: READ },
  hashtag_groups: { shoutory_app: READ },
  templates: { shoutory_app: READ },
  ideas: { shoutory_app: READ },
  idea_posts: { shoutory_app: READ },
  mention_cache: { shoutory_app: READ },
  utm_presets: { shoutory_app: READ },
  link_shortener_configs: {},
  short_links: { shoutory_app: READ },
  notification_kind_groups: {},
  notification_preferences: { shoutory_app: READ },
  digest_runs: { shoutory_app: READ },
  notification_targets: {},
  webhook_endpoints: {},
  webhook_endpoint_sequences: { shoutory_app: READ },
  webhook_event_types: {},
  webhook_deliveries: {},
  notification_deliveries: { shoutory_app: READ },
  idempotency_keys: {},
  operations: { shoutory_app: READ, shoutory_worker: READ },
  operation_media: { shoutory_app: READ, shoutory_worker: READ },
  operation_attempts: { shoutory_app: READ, shoutory_worker: READ },
  operation_evidence: { shoutory_app: READ, shoutory_worker: READ },
  operation_resolutions: { shoutory_app: READ, shoutory_worker: READ },
  usage_reservations: {},
  ledger_transitions: {},
  ai_model_profiles: { shoutory_app: READ },
  workspace_ai_settings: { shoutory_app: READ },
  ai_workspace_counters: { shoutory_app: READ },
  ai_calls: { shoutory_app: READ },
  // An answer is read only through a definer.
  ai_generations: {},
  ai_key_notices: {},
};
const COLUMN_GRANTS = [
  "shoutory_app workspaces.name UPDATE",
  "shoutory_app workspaces.slug UPDATE",
  "shoutory_app workspaces.colour UPDATE",
  "shoutory_app workspaces.default_tz UPDATE",
  "shoutory_app workspaces.lateness_tolerance UPDATE",
  "shoutory_app workspaces.week_start UPDATE",
  "shoutory_app workspaces.weekend_days UPDATE",
  "shoutory_app workspaces.portal_default_locale UPDATE",
  // The worker reads the seven columns of a channel it needs to act on an operation: no secret and no display column.
  ...[
    "id",
    "workspace_id",
    "provider_id",
    "provider_account_id",
    "instance_host",
    "connection_state",
    "capability_epoch",
  ].map((column) => `shoutory_worker channels.${column} SELECT`),
  // The bulk import worker reads what it needs to check rows and to propose queue slots: names, slots and sizes, no key.
  ...Object.entries({
    workspaces: ["id", "default_tz"],
    labels: ["id", "workspace_id", "name"],
    campaigns: ["id", "workspace_id", "name", "archived_at"],
    queues: ["id", "workspace_id", "name", "tz", "paused_at", "version", "created_at"],
    queue_slots: ["workspace_id", "queue_id", "weekday", "local_time"],
    queue_channels: ["workspace_id", "queue_id", "channel_id"],
    queue_slot_claims: ["workspace_id", "queue_id", "slot_at"],
    media_assets: ["id", "workspace_id", "state", "sha256", "mime", "width", "height", "duration_ms"],
    media_derivatives: ["workspace_id", "media_id", "profile", "state", "byte_size"],
    channel_capability_snapshots: ["workspace_id", "channel_id", "epoch", "limits"],
  }).flatMap(([table, columns]) => columns.map((column) => `shoutory_worker ${table}.${column} SELECT`)),
  // The mail sender names the workspace in a notice and links its page under the organization's address.
  "shoutory_worker workspaces.name SELECT",
  "shoutory_worker workspaces.organization_id SELECT",
  // The fencing token of a feed's claim is the one column of a feed the app role never reads.
  ...[
    "id",
    "workspace_id",
    "url",
    "mode",
    "interval_minutes",
    "etag",
    "last_modified",
    "failures",
    "next_fetch_at",
    "claimed_until",
    "last_fetched_at",
    "last_status",
    "last_counts",
    "active",
    "pause_reason",
    "notice_streak",
    "created_by",
    "version",
    "created_at",
    "updated_at",
    "queue_id",
    "daily_cap",
    "add_signature",
  ].map((column) => `shoutory_app rss_feeds.${column} SELECT`),
  // The sealed key of the link shortener is the one set of columns the app role never reads.
  ...[
    "id",
    "workspace_id",
    "kind",
    "endpoint",
    "url_field",
    "auth_header",
    "response_path",
    "generation",
    "created_by",
    "created_at",
    "updated_at",
  ].map((column) => `shoutory_app link_shortener_configs.${column} SELECT`),
  // The sealed secret of a chat target is the other set of columns the app role never reads.
  ...[
    "id",
    "workspace_id",
    "kind",
    "name",
    "event_groups",
    "generation",
    "consecutive_failures",
    "failing_since",
    "last_error_code",
    "created_at",
    "updated_at",
  ].map((column) => `shoutory_app notification_targets.${column} SELECT`),
  // The sealed secrets of a webhook endpoint, current and previous, are the columns the app role never reads.
  ...[
    "id",
    "workspace_id",
    "url",
    "event_types",
    "status",
    "consecutive_failures",
    "version",
    "generation",
    "overlap_until",
    "created_at",
    "updated_at",
  ].map((column) => `shoutory_app webhook_endpoints.${column} SELECT`),
  // The event's data and the claim of a delivery are the columns the app role never reads.
  ...[
    "id",
    "event_created_at",
    "workspace_id",
    "endpoint_id",
    "event_id",
    "event_type",
    "version",
    "sequence",
    "attempt",
    "automatic_step",
    "status",
    "class",
    "response_code",
    "response_excerpt",
    "attempted_at",
    "duration_ms",
    "next_attempt_at",
  ].map((column) => `shoutory_app webhook_deliveries.${column} SELECT`),
  // The digests of a client grant are the two columns the app role never reads.
  ...[
    "id",
    "workspace_id",
    "portal_contact_id",
    "scope",
    "expires_at",
    "revoked_at",
    "token_consumed_at",
    "created_by",
    "created_at",
    "handed",
  ].map((column) => `shoutory_app portal_grants.${column} SELECT`),
  // The secret hash of an API key is the one column the app role never reads.
  ...[
    "id",
    "organization_id",
    "public_id",
    "name",
    "scopes",
    "expires_at",
    "never_expires_reason",
    "last_used_at",
    "revoked_at",
    "created_by_actor_ref",
    "created_at",
  ].map((column) => `shoutory_app api_keys.${column} SELECT`),
  // The app role never reads the two digests of a share link, or the counters of the comments made through it.
  ...[
    "id",
    "workspace_id",
    "kind",
    "expires_at",
    "revoked_at",
    "last_used_at",
    "consumed_at",
    "created_by",
    "created_at",
  ].map((column) => `shoutory_app share_links.${column} SELECT`),
  // The digest of an invitation is the one column the app role never reads.
  ...[
    "id",
    "workspace_id",
    "email",
    "role_id",
    "expires_at",
    "accepted_at",
    "accepted_by",
    "revoked_at",
    "invited_by",
  ].map((column) => `shoutory_app invitations.${column} SELECT`),
  ...[
    "id",
    "organization_id",
    "email",
    "org_role",
    "expires_at",
    "accepted_at",
    "accepted_by",
    "revoked_at",
    "invited_by",
  ].map((column) => `shoutory_app organization_invitations.${column} SELECT`),
  // The app role never reads the sealed client secret of a provider, the domain's challenge digest, an organization's
  // salt or a session's sealed refresh token.
  ...[
    "id",
    "organization_id",
    "issuer",
    "client_id",
    "groups_claim",
    "admin_mapping_enabled",
    "created_at",
    "updated_at",
  ].map((column) => `shoutory_app sso_providers.${column} SELECT`),
  ...["id", "organization_id", "domain", "verified_at", "last_reverified_at", "enforced", "created_at"].map(
    (column) => `shoutory_app organization_sso_domains.${column} SELECT`,
  ),
  ...["organization_id", "created_at"].map(
    (column) => `shoutory_app organization_key_salts.${column} SELECT`,
  ),
  ...["session_id", "organization_id", "created_at"].map(
    (column) => `shoutory_app sso_session_tokens.${column} SELECT`,
  ),
  // The sealed key of an AI provider is the set of columns the app role never reads.
  ...[
    "id",
    "scope",
    "organization_id",
    "workspace_id",
    "provider_kind",
    "host_entry_id",
    "label",
    "last4",
    "generation",
    "created_by",
    "created_at",
    "updated_at",
    "revoked_at",
  ].map((column) => `shoutory_app ai_credentials.${column} SELECT`),
];

interface Held {
  tbl: string;
  role: string;
  priv: string;
}

async function templateOf(pool: Pool, table: string): Promise<string> {
  const found = await pool.query(
    `SELECT p.polname FROM pg_policy p WHERE p.polrelid = ('app.' || quote_ident($1))::regclass
       AND p.polname IN ('w_select', 'o_select', 'u_select')`,
    [table],
  );
  const names = found.rows.map((row) => row.polname as string);
  const match = ["w_select", "o_select", "u_select"].find((name) => names.includes(name));
  return match ? (match[0] as string).toUpperCase() : "none";
}

async function tableGrants(pool: Pool): Promise<{ present: string[]; held: Held[] }> {
  const held = await pool.query(
    `SELECT c.relname AS tbl, coalesce(r.rolname, 'PUBLIC') AS role, a.privilege_type AS priv
     FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
     LEFT JOIN pg_roles r ON r.oid = a.grantee
     WHERE c.relnamespace = 'app'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND (r.rolname = ANY ($1) OR a.grantee = 0)`,
    [RUNTIME_ROLES],
  );
  const present = await pool.query(
    `SELECT c.relname AS tbl FROM pg_class c
     WHERE c.relnamespace = 'app'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition`,
  );
  return { present: present.rows.map((row) => row.tbl as string), held: held.rows as Held[] };
}

function oneTable(tbl: string, mine: Held[], ceiling: string[]): string[] {
  const exact = EXACT[tbl];
  const extra = mine
    .filter((row) => !(exact ? (exact[row.role] ?? []) : ceiling).includes(row.priv))
    .map((row) => `app.${tbl} ${row.role} ${row.priv}`);
  const wanted = Object.entries(exact ?? {}).flatMap(([role, privileges]) =>
    privileges.map((priv) => ({ role, priv })),
  );
  const missing = wanted
    .filter(({ role, priv }) => !mine.some((row) => row.role === role && row.priv === priv))
    .map(({ role, priv }) => `app.${tbl} ${role} lacks ${priv}`);
  return [...extra, ...missing];
}

async function tableViolations(pool: Pool): Promise<string[]> {
  const { present, held } = await tableGrants(pool);
  const problems = Object.keys(EXACT)
    .filter((tbl) => !present.includes(tbl))
    .map((tbl) => `app.${tbl} is missing`);
  for (const tbl of present) {
    const ceiling = CEILING[await templateOf(pool, tbl)] as string[];
    const mine = held.filter((row) => row.tbl === tbl);
    problems.push(...oneTable(tbl, mine, ceiling));
  }
  return problems;
}

async function columnViolations(pool: Pool): Promise<string[]> {
  const found = await pool.query(
    `SELECT r.rolname || ' ' || c.relname || '.' || att.attname || ' ' || a.privilege_type AS grant
     FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid
     CROSS JOIN LATERAL aclexplode(att.attacl) a JOIN pg_roles r ON r.oid = a.grantee
     WHERE c.relnamespace = 'app'::regnamespace AND att.attacl IS NOT NULL AND r.rolname = ANY ($1)`,
    [RUNTIME_ROLES],
  );
  const held = found.rows.map((row) => row.grant as string);
  return [
    ...held.filter((grant) => !COLUMN_GRANTS.includes(grant)).map((grant) => `column ${grant}`),
    ...COLUMN_GRANTS.filter((grant) => !held.includes(grant)).map((grant) => `column ${grant} is missing`),
  ];
}

async function grantViolations(pool: Pool): Promise<string[]> {
  return [...(await tableViolations(pool)), ...(await columnViolations(pool))].sort();
}

function useClone(plant?: (admin: Client) => Promise<void>): () => TestDatabase {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    if (plant) await withAdminClient(env, db.name, plant);
  });
  afterAll(() => db.drop());
  return () => db;
}

describe("runtime role grants", () => {
  const clone = useClone();

  it("the runtime roles hold nothing beyond the template allowance and the exact table grants", async () => {
    expect(await grantViolations(clone().pool("owner"))).toEqual([]);
  });
});

describe("runtime role grants: a planted table grant is reported", () => {
  const clone = useClone(async (admin) => {
    await admin.query("CREATE TABLE app.fx_grants (workspace_id uuid NOT NULL)");
    await admin.query("SELECT app.apply_rls_template('app.fx_grants'::regclass, 'W')");
    await admin.query("GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON app.fx_grants TO shoutory_app");
  });

  it("TRUNCATE beyond the workspace-table grants is a violation", async () => {
    expect(await grantViolations(clone().pool("owner"))).toContain("app.fx_grants shoutory_app TRUNCATE");
  });
});

describe("runtime role grants: a planted column grant is reported", () => {
  const clone = useClone(async (admin) => {
    await admin.query("GRANT UPDATE (organization_id) ON app.workspaces TO shoutory_app");
  });

  it("UPDATE on workspaces.organization_id is a violation", async () => {
    expect(await grantViolations(clone().pool("owner"))).toContain(
      "column shoutory_app workspaces.organization_id UPDATE",
    );
  });
});
