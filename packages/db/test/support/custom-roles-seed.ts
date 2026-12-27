import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { freshWorkspace, plantChannel, plantOperation, plantPost } from "./approval-seed.js";

// Plants custom roles and their holders by plain SQL as the superuser, so no feature code is involved. A role key is
// `custom_` plus up to 25 hex digits, the shape the database derives itself.

export const VIEWER_CODES = ["posts.view", "library.view"];
export const LEAD_CODES = ["posts.view", "posts.edit", "library.view", "settings.manage"];
export const ADMIN_AREA_CODES = ["channels.manage", "audit.read", "portal.manage", "share.manage"] as const;

const AREA_VIEW: Record<string, string> = {
  "library.edit": "library.view",
  "channels.manage": "channels.view",
  "inbox.act": "inbox.view",
};

/** A list that holds one code plus the view codes that code needs. */
export const only = (code: string): string[] => [
  ...new Set(["posts.view", ...(AREA_VIEW[code] ? [AREA_VIEW[code]] : []), code]),
];

export const digest = (): Buffer => randomBytes(32);

export interface PlantedRole {
  id: string;
  key: string;
}

export async function plantRole(
  admin: Client,
  ws: string,
  codes: readonly string[],
  name = `role ${randomUUID().slice(0, 8)}`,
): Promise<PlantedRole> {
  const key = `custom_${randomUUID().replaceAll("-", "").slice(-25)}`;
  const found = await admin.query(
    "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, $2, $3, $4) RETURNING id, key",
    [ws, key, name, codes],
  );
  return found.rows[0] as PlantedRole;
}

export interface PlantedUser {
  id: string;
  email: string;
}

export async function plantUser(admin: Client, label: string): Promise<PlantedUser> {
  const id = randomUUID();
  const email = `${label}-${id.slice(0, 8)}@example.test`;
  await admin.query('INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)', [
    id,
    `roles-${label}`,
    email,
  ]);
  return { id, email };
}

/** A new verified user who holds the given role (a custom role of the workspace or a built-in one) in it. */
export async function plantHolder(
  admin: Client,
  ws: string,
  roleKey: string,
  label = "holder",
): Promise<PlantedUser> {
  const user = await plantUser(admin, label);
  await admin.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.key = $3 AND (r.workspace_id IS NULL OR r.workspace_id = $1)))`,
    [ws, user.id, roleKey],
  );
  return user;
}

/** A new verified user holding a new custom role with exactly these codes. */
export async function plantHolderOf(
  admin: Client,
  ws: string,
  codes: readonly string[],
  label = "holder",
): Promise<PlantedUser & { role: PlantedRole }> {
  const role = await plantRole(admin, ws, codes);
  return { ...(await plantHolder(admin, ws, role.key, label)), role };
}

export async function plantInvitationFor(
  admin: Client,
  ws: string,
  role: PlantedRole,
  invitedBy: string,
  email: string,
  token: Buffer,
): Promise<void> {
  await admin.query(
    `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, invited_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + interval '1 day')`,
    [ws, email, role.id, token, invitedBy],
  );
}

export interface OrgScene {
  org: string;
  owner: string;
  admin: string;
  member: string;
  otherOrg: string;
  otherAdmin: string;
}

/** Two organizations: the first has an Owner, an Admin and a plain member, the second an Admin of its own. */
export async function plantOrgScene(admin: Client): Promise<OrgScene> {
  const make = async (label: string) =>
    (
      await admin.query(
        "INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'team') RETURNING id",
        [`${label}-${randomUUID().slice(0, 8)}`],
      )
    ).rows[0].id as string;
  const org = await make("invite-org");
  const otherOrg = await make("invite-other");
  const people = { owner: "owner", admin: "admin", member: "member" } as const;
  const ids: Record<string, string> = {};
  for (const [label, role] of Object.entries(people)) {
    ids[label] = (await plantUser(admin, `org-${label}`)).id;
    await admin.query(
      "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, $3)",
      [org, ids[label], role],
    );
  }
  const otherOwner = (await plantUser(admin, "other-org-owner")).id;
  await admin.query(
    "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner')",
    [otherOrg, otherOwner],
  );
  const otherAdmin = (await plantUser(admin, "other-org-admin")).id;
  await admin.query(
    "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'admin')",
    [otherOrg, otherAdmin],
  );
  return {
    org,
    otherOrg,
    otherAdmin,
    owner: ids.owner as string,
    admin: ids.admin as string,
    member: ids.member as string,
  };
}

/** Everything one definer of any family may touch, planted in one workspace of its own. */
export interface FamilyWorld {
  ws: string;
  /** The custom-role holder who calls. */
  who: string;
  channel: string;
  /** A channel an Admin disabled, the one `channel_enable` acts on. */
  disabledChannel: string;
  post: string;
  version: string;
  variant: string;
  /** A scheduled post with no send, which only its schedule holds. */
  unsentPost: string;
  unsentVariant: string;
  /** An operation that waits (`pending`) and one that was missed, each on its own post. */
  operation: string;
  missedOperation: string;
  missedVariant: string;
  /** A member holding only posts.view, strictly below any caller with another code. */
  lowMember: string;
  /** The key of the role the low member holds: a role every caller with another code may still assign. */
  lowRoleKey: string;
  /** A comment by another member. */
  comment: string;
  /** A pending invitation by another member. */
  invitation: string;
}

// A post of its own whose target was missed, the state a resolution moves.
async function plantMissed(admin: Client, ws: string, author: string | undefined) {
  const channel = await plantChannel(admin, ws);
  const planted = await plantPost(admin, ws, { channels: [channel], state: "scheduled", author });
  const missedVariant = planted.variants[0] as string;
  await admin.query("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [
    missedVariant,
  ]);
  const missedOperation = await plantOperation(admin, ws, {
    variant: missedVariant,
    channel,
    state: "missed",
  });
  return { missedVariant, missedOperation };
}

async function plantDisabledChannel(admin: Client, ws: string): Promise<string> {
  const channel = await plantChannel(admin, ws);
  await admin.query(
    `UPDATE app.channels SET connection_state = 'disabled', state_reason = 'admin_disabled',
       disabled_from_state = 'connected' WHERE id = $1`,
    [channel],
  );
  return channel;
}

/** A comment and an invitation that someone else made. */
async function plantByAnother(
  admin: Client,
  ws: string,
  planted: { post: string; version: string },
  roleId: string,
): Promise<{ comment: string; invitation: string }> {
  const author = await plantUser(admin, "comment-author");
  await admin.query(
    "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
    [ws, author.id, roleId],
  );
  const comment = (
    await admin.query(
      `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
       VALUES ($1, $2, $3, 'team', 'member', $4, 'a comment by someone else') RETURNING id`,
      [ws, planted.post, planted.version, author.id],
    )
  ).rows[0].id as string;
  const invitation = (
    await admin.query(
      `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, invited_by, expires_at)
       VALUES ($1, $2, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer'), $3, $4, now() + interval '1 day')
       RETURNING id`,
      [ws, `family-${randomUUID().slice(0, 8)}@example.test`, digest(), author.id],
    )
  ).rows[0].id as string;
  return { comment, invitation };
}

/**
 * A workspace with a holder of `codes` and the rows the definers of every family read. The post is written by the
 * holder when `authorIsHolder`, else by the built-in editor.
 */
export async function plantFamilyWorld(
  admin: Client,
  codes: readonly string[],
  authorIsHolder = false,
): Promise<FamilyWorld> {
  const ws = await freshWorkspace(admin);
  const holder = await plantHolderOf(admin, ws, codes, "family");
  const low = await plantHolderOf(admin, ws, ["posts.view"], "low");
  const channel = await plantChannel(admin, ws);
  const planted = await plantPost(admin, ws, {
    channels: [channel],
    state: "scheduled",
    author: authorIsHolder ? holder.id : undefined,
  });
  const variant = planted.variants[0] as string;
  const operation = await plantOperation(admin, ws, { variant, channel, state: "pending" });
  const { missedVariant, missedOperation } = await plantMissed(
    admin,
    ws,
    authorIsHolder ? holder.id : undefined,
  );
  const disabledChannel = await plantDisabledChannel(admin, ws);
  const unsent = await plantPost(admin, ws, {
    channels: [channel],
    state: "scheduled",
    author: authorIsHolder ? holder.id : undefined,
  });
  const { comment, invitation } = await plantByAnother(admin, ws, planted, holder.role.id);
  return {
    ws,
    who: holder.id,
    channel,
    disabledChannel,
    post: planted.post,
    version: planted.version,
    variant,
    unsentPost: unsent.post,
    unsentVariant: unsent.variants[0] as string,
    operation,
    missedOperation,
    missedVariant,
    lowMember: low.id,
    lowRoleKey: low.role.key,
    comment,
    invitation,
  };
}
