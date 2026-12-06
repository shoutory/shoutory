import { randomUUID } from "node:crypto";
import type { Client } from "pg";

// Organizations, workspaces and members planted as the superuser, for the tests of the all-clients scope. Every call
// makes its own organization, so one test never meets another's rows.
const ROLE = (key: string) =>
  `(SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = '${key}')`;

export async function plantUser(admin: Client, label: string): Promise<string> {
  const id = randomUUID();
  await admin.query('INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)', [
    id,
    `clients-${label}`,
    `${label}-${id}@example.test`,
  ]);
  return id;
}

export async function plantOrganization(
  admin: Client,
  o: { type?: string; owner?: string } = {},
): Promise<{ org: string; owner: string }> {
  const org = randomUUID();
  const owner = o.owner ?? (await plantUser(admin, "org-owner"));
  await admin.query("INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, $2, $2, $3)", [
    org,
    `clients-org-${org}`,
    o.type ?? "team",
  ]);
  await admin.query(
    "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner')",
    [org, owner],
  );
  return { org, owner };
}

// The stored Owner of a workspace is a user of its own, so a test member never has to be the Owner.
export async function plantClient(admin: Client, org: string, name: string): Promise<string> {
  const ws = randomUUID();
  const holder = await plantUser(admin, "ws-owner");
  await admin.query(
    "INSERT INTO app.workspaces (id, organization_id, name, slug, colour) VALUES ($1, $2, $3, $3, '#3366cc')",
    [ws, org, `${name}-${ws}`],
  );
  await admin.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, ${ROLE("owner")})`,
    [ws, holder],
  );
  return ws;
}

export async function plantMember(
  admin: Client,
  ws: string,
  user: string,
  role: string,
  status: "active" | "suspended" = "active",
): Promise<void> {
  await admin.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id, status) VALUES ($1, $2, ${ROLE(role)}, $3)`,
    [ws, user, status],
  );
}

export async function plantOrgMember(
  admin: Client,
  org: string,
  user: string,
  orgRole: string,
): Promise<void> {
  await admin.query(
    "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, $3)",
    [org, user, orgRole],
  );
}

export const archive = (admin: Client, ws: string) =>
  admin.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [ws]);
export const requestDeletion = (admin: Client, ws: string) =>
  admin.query("UPDATE app.workspaces SET deletion_requested_at = now() WHERE id = $1", [ws]);

// A current channel token as a connect left it; the sealed columns hold placeholder bytes because nothing opens them.
export async function plantToken(
  admin: Client,
  ws: string,
  channel: string,
  o: { expiresIn: string; refreshDigest: string | null },
): Promise<void> {
  const bytes = Buffer.alloc(16, 1);
  await admin.query(
    `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv, ciphertext,
       auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_token_digest)
     VALUES ($1, $2, 1, 'channel_token', 1, 'test-key', $3, $3, $3, $3, $3, $3, now() + $4::interval, $5)`,
    [ws, channel, bytes, o.expiresIn, o.refreshDigest],
  );
}

export async function plantChannelRow(
  admin: Client,
  ws: string,
  o: { state: string; deadlineIn?: string; reason?: string; account?: string },
): Promise<string> {
  const account = o.account ?? randomUUID();
  return (
    await admin.query(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state,
         state_reason, reconnect_deadline)
       VALUES ($1, 'clients-floor', 'profile', $2, $2, $3, $4, CASE WHEN $5::text IS NULL THEN NULL ELSE now() + $5::interval END)
       RETURNING id`,
      [
        ws,
        account,
        o.state,
        o.reason ?? (o.state === "disabled" ? "admin_disabled" : null),
        o.deadlineIn ?? null,
      ],
    )
  ).rows[0].id as string;
}
