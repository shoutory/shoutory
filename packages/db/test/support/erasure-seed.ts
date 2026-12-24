import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantChannel, plantPolicy, plantPost, plantRequest } from "./approval-seed.js";
import { plantClient, plantMember, plantOrganization, plantUser } from "./clients-seed.js";
import { plantContact, plantGrant as plantPortalGrant } from "./portal-seed.js";
import { plantShareLink } from "./share-seed.js";

// One value per scene, planted in every secret-bearing column of it: 32 characters so it also fits the 32-byte digest
// columns, and different per scene because those columns are unique. A descriptive low-entropy value, so the secret
// scanner stays quiet.
let planted = 0;
const newCanary = (): string => `canary-export-secret-${String(++planted).padStart(11, "0")}`;

// The ways one value can appear in a file: as it is, percent-encoded byte by byte, hex, base64 at each of its three
// alignments (a value inside longer text is aligned by whatever precedes it), and as JSON \u escapes.
export function canaryForms(value: string): Record<string, string[]> {
  const bytes = Buffer.from(value, "utf8");
  const pct = [...bytes].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  const base64 = [0, 1, 2].map((lead) => {
    const encoded = Buffer.concat([Buffer.alloc(lead, 0x41), bytes]).toString("base64");
    return encoded.slice(Math.ceil((lead * 4) / 3), -2);
  });
  const escaped = [...value].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
  return { raw: [value], percent: [pct], hex: [bytes.toString("hex")], base64, json: [escaped] };
}

// The definers of the export, erasure and deletion slice, called the way the routes and jobs call them.
export const SQL = {
  requestExport: "SELECT app.request_workspace_export($1, $2, $3, $4) AS id",
  claimExport: "SELECT * FROM app.workspace_export_claim($1, $2, $3, $4)",
  extendExport: "SELECT app.workspace_export_extend($1, $2, $3, $4) AS held",
  endExport: "SELECT app.workspace_export_end($1, $2, $3, $4, $5, $6, $7) AS held",
  exportPage: "SELECT * FROM app.workspace_export_page($1, $2, $3, $4, $5)",
  requestUserExport: "SELECT app.request_user_export($1, $2, $3) AS id",
  readUserExport: "SELECT app.user_export_read($1) AS data",
  requestDeletion: "SELECT app.request_workspace_deletion($1, $2, $3, $4, $5, $6)",
  restore: "SELECT app.restore_workspace($1, $2, $3, $4)",
  purge: "SELECT app.purge_workspace($1, $2) AS outcome",
  requestOrgDeletion: "SELECT app.request_organization_deletion($1, $2, $3, $4, $5, $6)",
  restoreOrg: "SELECT app.restore_organization($1, $2, $3, $4)",
  purgeOrg: "SELECT app.purge_organization($1, $2) AS outcome",
  orgDeletionState: "SELECT app.organization_deletion_state($1) AS requested",
  requestErasure: "SELECT app.request_erasure($1, $2, $3, $4, $5, $6) AS id",
  applyErasure: "SELECT app.apply_erasure($1, $2)",
} as const;

// A purge is one batch a call, so a row that wants its end asks until the answer is no longer `more`.
export async function untilPurged<T extends { rows: Record<string, unknown>[] }>(
  ask: () => Promise<T>,
): Promise<T> {
  let answer = await ask();
  for (let calls = 1; answer.rows[0]?.outcome === "more" && calls < 500; calls++) answer = await ask();
  return answer;
}

// Stands in for the keyed digest of a subject's id that the API makes with the instance pepper.
export const subjectHmac = (id: string): Buffer => createHash("sha256").update(`subject-${id}`).digest();

export const seatIn = (s: Pick<Scene, "org" | "ws">, user: string): TenantCtx => ({
  principalKind: "user",
  principalId: user,
  organizationId: s.org,
  workspaceIds: [s.ws],
  writeWorkspaceId: s.ws,
});
export const jobAs = (jobPurpose: string): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  jobPurpose,
});

export const DAY = 24 * 3600 * 1000;
export const GRACE_DAYS = 30;
export const later = (days: number): Date => new Date(Date.now() + days * DAY);

export interface Scene {
  canary: string;
  org: string;
  ws: string;
  name: string;
  owner: string;
  admin: string;
  editor: string;
  channel: string;
  post: string;
  version: string;
  variant: string;
  contact: string;
  portalGrant: string;
  shareLink: string;
  member: string;
}

const ROLE = (key: string) =>
  `(SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = '${key}')`;

// A workspace in an organization of its own, with members, a channel and a post, a channel credential, a portal
// contact with a grant, a share link, a salt, and the canary in every secret-bearing column.
export async function plantScene(admin: Client, label: string): Promise<Scene> {
  const { org } = await plantOrganization(admin);
  const ws = await plantClient(admin, org, label);
  const holder = (
    await admin.query<{ user_id: string }>(
      `SELECT user_id FROM app.workspace_members WHERE workspace_id = $1 AND role_id = ${ROLE("owner")}`,
      [ws],
    )
  ).rows[0]?.user_id as string;
  const adminUser = await plantUser(admin, "scene-admin");
  const editor = await plantUser(admin, "scene-editor");
  const member = await plantUser(admin, "scene-member");
  await plantMember(admin, ws, adminUser, "admin");
  await plantMember(admin, ws, editor, "editor");
  await plantMember(admin, ws, member, "viewer");
  const name = (await admin.query<{ name: string }>("SELECT name FROM app.workspaces WHERE id = $1", [ws]))
    .rows[0]?.name as string;
  const channel = await plantChannel(admin, ws);
  const planted = await plantPost(admin, ws, { author: editor, channels: [channel] });
  const contact = await plantContact(admin, ws);
  const { grant } = await plantPortalGrant(admin, ws, contact, {
    items: [{ post: planted.post, version: planted.version }],
  });
  const link = await plantShareLink(admin, ws, "calendar");
  await admin.query("INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES ($1, $2)", [
    ws,
    Buffer.alloc(32, label.length),
  ]);
  await admin.query("INSERT INTO app.organization_key_salts (organization_id, salt) VALUES ($1, $2)", [
    org,
    Buffer.alloc(32, label.length + 1),
  ]);
  const canary = newCanary();
  await plantCanaries(admin, { ws, channel, grant, link: link.link, user: holder, canary });
  return {
    canary,
    org,
    ws,
    name,
    owner: holder,
    admin: adminUser,
    editor,
    channel,
    post: planted.post,
    version: planted.version,
    variant: planted.variants[0] as string,
    contact,
    portalGrant: grant,
    shareLink: link.link,
    member,
  };
}

async function plantCanaries(
  admin: Client,
  o: { ws: string; channel: string; grant: string; link: string; user: string; canary: string },
): Promise<void> {
  const bytes = Buffer.from(o.canary, "utf8");
  await admin.query(
    `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
       ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_token_digest)
     VALUES ($1, $2, 1, 'channel_token', 1, 'test-key', $3, $3, $3, $3, $3, $3, now() + interval '1 hour', $4)`,
    [o.ws, o.channel, bytes, o.canary],
  );
  await admin.query(
    "UPDATE app.portal_grants SET token_hash = $3, device_cookie_hash = $3 WHERE workspace_id = $1 AND id = $2",
    [o.ws, o.grant, bytes],
  );
  await admin.query("UPDATE app.share_links SET token_hash = $3 WHERE workspace_id = $1 AND id = $2", [
    o.ws,
    o.link,
    bytes,
  ]);
  await admin.query(
    `INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars, link_ciphertext, link_iv,
       link_auth_tag, link_wrap_iv, link_wrap_tag, link_wrapped_dek, link_key_id, link_format_version,
       link_generation, link_digest)
     VALUES ($1, $2, 'canary-recipient@example.test', 'magic_link', 'en', '{}'::jsonb, $3, $3, $3, $3, $3, $3,
       'test-key', 1, 1, $4)`,
    [randomUUID(), o.ws, bytes, "0".repeat(64)],
  );
  const account = randomUUID();
  await admin.query(
    `INSERT INTO auth.account (id, account_id, provider_id, user_id, password, created_at, updated_at)
     VALUES ($1, $4, 'credential', $2, $3, now(), now())`,
    [account, o.user, o.canary, account],
  );
  await admin.query(
    `INSERT INTO auth.session (id, expires_at, token, created_at, updated_at, user_id)
     VALUES ($1, now() + interval '1 day', $2, now(), now(), $3)`,
    [randomUUID(), o.canary, o.user],
  );
}

export const CLIENT_NAME = "Client Reviewer Name";
export const CLIENT_EMAIL = "client-reviewer@example.test";

export interface Decisions {
  request: string;
  identity: string;
  memberDecision: string;
  portalDecision: string;
}

// An approval request with a member's decision and a portal contact's decision that names the contact's claimed
// identity and grant, each with an audit row, as a client approval leaves them.
export async function plantDecisions(admin: Client, s: Scene): Promise<Decisions> {
  const { policy, plan } = await plantPolicy(admin, s.ws, {
    steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [s.admin] }],
  });
  const request = await plantRequest(admin, s.ws, {
    planted: { post: s.post, version: s.version, variants: [s.variant], channels: [s.channel] },
    policy,
    plan,
    requestedBy: s.editor,
  });
  const identity = (
    await admin.query(
      `INSERT INTO app.portal_contact_identities (workspace_id, portal_contact_id, claimed_name, claimed_email)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [s.ws, s.contact, CLIENT_NAME, CLIENT_EMAIL],
    )
  ).rows[0].id as string;
  const memberDecision = (
    await admin.query(
      `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision,
         cycle, comment)
       VALUES ($1, $2, 1, 'member', $3, 'approve', 0, 'looks right') RETURNING id`,
      [s.ws, request, s.admin],
    )
  ).rows[0].id as string;
  const portalDecision = (
    await admin.query(
      `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision,
         cycle, claimed_identity_id, portal_grant_id, comment)
       VALUES ($1, $2, 1, 'portal', $3, 'approve', 0, $4, $5, 'approved by the client') RETURNING id`,
      [s.ws, request, s.contact, identity, s.portalGrant],
    )
  ).rows[0].id as string;
  await admin.query(
    "INSERT INTO app.portal_decision_ips (decision_id, workspace_id, ip, ip_hmac) VALUES ($1, $2, $3, $4)",
    [portalDecision, s.ws, Buffer.alloc(4, 1), Buffer.alloc(32, 2)],
  );
  for (const [kind, ref] of [
    ["user", s.admin],
    ["portal", s.contact],
  ] as const) {
    await admin.query(
      "SELECT app.audit_append($1, $2, $3, $4, 'approval.decided', 'approval_request', $5, $6, NULL, '{}'::jsonb)",
      [s.ws, s.org, kind, ref, request, `req-${randomUUID()}`],
    );
  }
  return { request, identity, memberDecision, portalDecision };
}

// Every audit and decision row of a workspace as text, to prove an erasure or a purge left them byte for byte.
export async function ledgerRowsOf(admin: Client, ws: string): Promise<{ audit: string; decisions: string }> {
  const audit = await admin.query<{ fp: string }>(
    "SELECT coalesce(string_agg(l::text, '|' ORDER BY l.at, l.id), '') AS fp FROM app.audit_logs AS l WHERE l.workspace_id = $1",
    [ws],
  );
  const decisions = await admin.query<{ fp: string }>(
    "SELECT coalesce(string_agg(d::text, '|' ORDER BY d.id), '') AS fp FROM app.approval_decisions AS d WHERE d.workspace_id = $1",
    [ws],
  );
  return { audit: audit.rows[0]?.fp ?? "", decisions: decisions.rows[0]?.fp ?? "" };
}

// The first audit row of the workspace's chain that does not hold, on every day it has rows; none means it verifies.
export async function brokenAuditRows(admin: Client, ws: string): Promise<string[]> {
  const days = await admin.query<{ day: string }>(
    "SELECT DISTINCT (at AT TIME ZONE 'UTC')::date::text AS day FROM app.audit_logs WHERE workspace_id = $1",
    [ws],
  );
  const broken: string[] = [];
  for (const { day } of days.rows) {
    const found = await admin.query<{ id: string }>(
      "SELECT id FROM app.audit_chain_check($1::date, $2, true)",
      [day, ws],
    );
    broken.push(...found.rows.map((row) => row.id));
  }
  return broken;
}

// An operation of the scene's channel in the given state and effect, written past the triggers as the superuser.
export async function plantOperationOf(
  admin: Client,
  s: Scene,
  o: { state: string; effect: "none" | "possible" | "confirmed" },
): Promise<string> {
  // A target of its own, since only one operation may be in flight for a target.
  const target = await plantPost(admin, s.ws, { author: s.editor, channels: [s.channel] });
  const variant = target.variants[0] as string;
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    const made = await admin.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
       VALUES ($1, $2, $3, 'approval-floor', 'publish.approval-floor', 'publish', $4, $5, 1, 'S', now(),
         now() + interval '2 hours', $6, $7) RETURNING id`,
      [s.ws, variant, s.channel, o.state, o.effect, `erasure-${randomUUID()}`, s.editor],
    );
    await admin.query("COMMIT");
    return made.rows[0].id as string;
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

// The catalog rows a workspace purge or export is driven by.
export interface CatalogRow {
  table_name: string;
  scope: "workspace" | "organization";
  exported: boolean;
  purged: boolean;
  exempt_reason: string | null;
}
export const readCatalog = async (admin: Client): Promise<CatalogRow[]> =>
  (await admin.query("SELECT * FROM app.tenant_data_catalog ORDER BY table_name")).rows as CatalogRow[];

// A fingerprint of every row a workspace holds in the given tables, to prove another workspace's purge left it alone.
export async function fingerprint(admin: Client, tables: string[], column: string, id: string) {
  const out: Record<string, string> = {};
  for (const table of tables) {
    const { rows } = await admin.query<{ fp: string }>(
      `SELECT coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), 'none') AS fp
       FROM app.${table} AS t WHERE t.${column} = $1`,
      [id],
    );
    out[table] = rows[0]?.fp ?? "none";
  }
  return out;
}
