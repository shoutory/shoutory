import { randomUUID } from "node:crypto";
import { SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { addMember, ask, connectApp, createKey, type Member, ownerOf, signIn } from "./restore-api.js";
import type { Running, World } from "./restore-world.js";

// Each row is one act a person does after the backup. `prepare` builds what the act needs before the backup and gives
// back the act and the look: what the copy would let through again if the act were forgotten.
export interface Staged {
  readonly act: (live: Running) => Promise<unknown>;
  readonly look: (api: Running) => Promise<unknown>;
}

export interface Place {
  readonly world: World;
  readonly workspace: string;
  readonly organization: string;
  readonly owner: Member;
  /** The instance admin of the install. */
  readonly admin: Member;
}

export interface Act {
  readonly action: string;
  readonly kept: unknown;
  readonly prepare: (at: Place, live: Running) => Promise<Staged>;
}

export async function placeIn(world: World, admin: Member): Promise<Place> {
  const workspace = await world.seed.workspace();
  const [row] = await world.rows("SELECT organization_id AS id FROM app.workspaces WHERE id = $1", [
    workspace,
  ]);
  return { world, workspace, organization: String(row?.id), owner: await ownerOf(world, workspace), admin };
}

// A fresh sign-in, so a step-up holds. The buckets are emptied first: the rows sign in far more often than a person.
async function session(at: Place, api: Running, who = at.owner): Promise<string> {
  await at.world.rows("DELETE FROM app.rate_buckets");
  const signed = await signIn(api, who.email);
  if (signed.status !== 200) throw new Error(`${who.email} cannot sign in: ${signed.status}`);
  return signed.cookie;
}

type How = Parameters<typeof ask>[2];

async function done(api: Running, path: string, how: How) {
  const answer = await ask(api, path, how);
  if (answer.status >= 400) {
    throw new Error(`${how?.method ?? "POST"} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  return answer;
}

/** The act as the workspace's owner, or as someone else, with a session of its own. */
const as = (at: Place, path: string, how: How, who?: Member) => async (live: Running) =>
  done(live, path, { ...how, cookie: await session(at, live, who) });

const letIn = (status: number) => (status < 400 ? "let in" : "refused");

const reads = async (at: Place, api: Running, who: Member, path = "posts") => {
  const cookie = await session(at, api, who);
  return letIn((await ask(api, `/api/v1/workspaces/${at.workspace}/${path}`, { cookie })).status);
};

const column = async (at: Place, sql: string, values: unknown[]) =>
  (await at.world.rows(sql, values))[0]?.value ?? null;

const roleOf = (at: Place, userId: string) =>
  column(
    at,
    `SELECT r.key AS value FROM app.workspace_members m JOIN app.roles r ON r.id = m.role_id
     WHERE m.workspace_id = $1 AND m.user_id = $2`,
    [at.workspace, userId],
  );

const memberActs: Act[] = [
  {
    action: "member.role_changed",
    kept: ["refused", "let in"],
    prepare: async (at) => {
      const member = await addMember(at.world, at.workspace, "admin");
      const path = `/api/v1/workspaces/${at.workspace}/members/${member.userId}`;
      return {
        act: as(at, path, { method: "PATCH", body: { role_key: "viewer" } }),
        look: async (api) => [await reads(at, api, member, "members"), await reads(at, api, member)],
      };
    },
  },
  {
    action: "member.left",
    kept: ["refused", "let in"],
    prepare: async (at) => {
      const member = await addMember(at.world, at.workspace, "editor");
      const path = `/api/v1/workspaces/${at.workspace}/members/me/leave`;
      return {
        act: as(at, path, { method: "POST" }, member),
        look: async (api) => [await reads(at, api, member), await reads(at, api, at.owner)],
      };
    },
  },
  {
    action: "member.approval_requirement_changed",
    kept: true,
    prepare: async (at) => {
      const member = await addMember(at.world, at.workspace, "editor");
      const path = `/api/v1/workspaces/${at.workspace}/members/${member.userId}/needs-approval`;
      const sql =
        "SELECT needs_approval AS value FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2";
      return {
        act: as(at, path, { method: "PUT", body: { needs_approval: true } }),
        look: () => column(at, sql, [at.workspace, member.userId]),
      };
    },
  },
  {
    action: "organization.member_removed",
    kept: ["refused", "let in"],
    prepare: async (at) => {
      const member = await addMember(at.world, at.workspace, "editor");
      const path = `/api/v1/organizations/${at.organization}/members/${member.userId}`;
      return {
        act: as(at, path, { method: "DELETE" }),
        look: async (api) => [await reads(at, api, member), await reads(at, api, at.owner)],
      };
    },
  },
  {
    action: "workspace.owner_transferred",
    kept: ["admin", "owner"],
    prepare: async (at) => {
      const next = await addMember(at.world, at.workspace, "admin");
      const path = `/api/v1/workspaces/${at.workspace}/members/${next.userId}`;
      return {
        act: as(at, path, { method: "PATCH", body: { role_key: "owner" } }),
        look: async () => [await roleOf(at, at.owner.userId), await roleOf(at, next.userId)],
      };
    },
  },
  {
    action: "role.updated",
    kept: ["refused", "let in"],
    prepare: async (at, live) => {
      const member = await addMember(at.world, at.workspace, "editor");
      const roles = `/api/v1/workspaces/${at.workspace}/roles`;
      const wide = { name: "Auditor", permissions: ["posts.view", "settings.manage"] };
      await as(at, roles, { body: wide })(live);
      const [role] = await at.world.rows("SELECT id, key FROM app.roles WHERE workspace_id = $1", [
        at.workspace,
      ]);
      const path = `/api/v1/workspaces/${at.workspace}/members/${member.userId}`;
      await as(at, path, { method: "PATCH", body: { role_key: role?.key } })(live);
      const narrow = { name: "Auditor", permissions: ["posts.view"] };
      return {
        act: as(at, `${roles}/${role?.id}`, { method: "PATCH", body: narrow }),
        look: async (api) => [await reads(at, api, member, "members"), await reads(at, api, member)],
      };
    },
  },
  {
    action: "user.reinstated",
    // Suspended before the backup and reinstated after it, and one suspended and reinstated after it.
    kept: [200, 200],
    prepare: async (at, live) => {
      const before = await addMember(at.world, at.workspace, "editor");
      const after = await addMember(at.world, at.workspace, "editor");
      const set = (who: Member, suspended: boolean) =>
        as(at, `/api/v1/admin/users/${who.userId}/suspension`, { body: { suspended } }, at.admin);
      await set(before, true)(live);
      const signs = async (api: Running, who: Member) => {
        await at.world.rows("DELETE FROM app.rate_buckets");
        return (await signIn(api, who.email)).status;
      };
      return {
        act: async (later) => {
          await set(before, false)(later);
          await set(after, true)(later);
          await set(after, false)(later);
        },
        look: async (api) => [await signs(api, before), await signs(api, after)],
      };
    },
  },
  {
    action: "auth.social_unlink",
    kept: 0,
    prepare: async (at) => {
      const member = await addMember(at.world, at.workspace, "editor");
      const [linked] = await at.world.rows(
        `INSERT INTO auth.account (user_id, account_id, provider_id) VALUES ($1, $2, 'github') RETURNING id`,
        [member.userId, randomUUID()],
      );
      const body = { accountId: linked?.id };
      const count =
        "SELECT count(*)::int AS value FROM auth.account WHERE user_id = $1 AND provider_id = 'github'";
      return {
        act: as(at, "/api/auth/social/unlink", { body }, member),
        look: () => column(at, count, [member.userId]),
      };
    },
  },
];

const keyActs: Act[] = [
  {
    action: "api_key.reassigned",
    kept: true,
    prepare: async (at, live) => {
      const next = await addMember(at.world, at.workspace, "admin");
      const { id } = await createKey(at.world, live, await session(at, live), at.workspace);
      const sql = "SELECT created_by_actor_ref = $2 AS value FROM app.api_keys WHERE id = $1";
      return {
        act: as(at, `/api/v1/api-keys/${id}/reassign`, { body: { user_id: next.userId } }),
        look: () => column(at, sql, [id, next.userId]),
      };
    },
  },
  {
    action: "agent_policy.saved",
    kept: "supervised",
    prepare: async (at, live) => {
      const { id } = await createKey(at.world, live, await session(at, live), at.workspace);
      const sql = "SELECT mode AS value FROM app.agent_policies WHERE api_key_id = $1";
      const [policy] = await at.world.rows(
        "SELECT id, version FROM app.agent_policies WHERE api_key_id = $1",
        [id],
      );
      const path = `/api/v1/workspaces/${at.workspace}/agent-policies/${policy?.id}`;
      const save = (mode: string, version: number) =>
        as(at, path, {
          method: "PUT",
          body: { expected_version: version, mode, daily_post_cap: 5, allowed_kinds: ["create_draft"] },
        });
      await save("bounded", Number(policy?.version))(live);
      return {
        act: save("supervised", Number(policy?.version) + 1),
        look: () => column(at, sql, [id]),
      };
    },
  },
  {
    action: "oauth.grant_scopes_changed",
    kept: ["posts:read"],
    prepare: async (at, live) => {
      const cookie = await session(at, live);
      await connectApp(live, cookie, at.workspace, "offline_access posts:read posts:schedule");
      const [grant] = await at.world.rows(
        "SELECT id, scopes FROM app.oauth_workspace_grants WHERE user_id = $1",
        [at.owner.userId],
      );
      const body = { scopes: ["posts:read"], previous_scopes: grant?.scopes };
      const sql =
        "SELECT array_remove(scopes, 'offline_access') AS value FROM app.oauth_workspace_grants WHERE id = $1";
      return {
        act: as(at, `/api/me/connected-apps/grants/${grant?.id}`, { method: "PATCH", body }),
        look: () => column(at, sql, [grant?.id]),
      };
    },
  },
  {
    action: "oauth.client_deleted",
    kept: ["let in", false],
    prepare: async (at, live) => {
      const list = `/api/v1/workspaces/${at.workspace}/oauth-apps`;
      const body = { name: "Fixture app", redirect_uris: ["https://app.customer.example.test/cb"] };
      const made = await as(at, list, { body })(live);
      const id = (made.body.data as { client_id: string }).client_id;
      return {
        act: as(at, `/api/v1/oauth-apps/${id}`, { method: "DELETE" }),
        look: async (api) => {
          const listed = await ask(api, list, { cookie: await session(at, api) });
          return [letIn(listed.status), JSON.stringify(listed.body).includes(id)];
        },
      };
    },
  },
];

async function targetOf(at: Place): Promise<string> {
  const [row] = await at.world.rows(
    `INSERT INTO app.notification_targets (workspace_id, kind, name, event_groups, secret_format_version,
       secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag,
       secret_wrapped_dek)
     VALUES ($1, 'slack', 'team', '{post_failed}', 1, 'k1', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00')
     RETURNING id`,
    [at.workspace],
  );
  return String(row?.id);
}

const targetActs: Act[] = [
  {
    action: "notification.target_deleted",
    kept: 0,
    prepare: async (at) => {
      const id = await targetOf(at);
      const sql = "SELECT count(*)::int AS value FROM app.notification_targets WHERE id = $1";
      const path = `/api/v1/workspaces/${at.workspace}/notification-targets/${id}`;
      return { act: as(at, path, { method: "DELETE" }), look: () => column(at, sql, [id]) };
    },
  },
  {
    action: "notification.target_rotated",
    kept: true,
    prepare: async (at) => {
      const id = await targetOf(at);
      // Read through the row as JSON: the column that switches a target off does not exist yet.
      const sql = `SELECT to_jsonb(t.*) ->> 'off_since' IS NOT NULL AS value
        FROM app.notification_targets t WHERE id = $1`;
      const body = {
        kind: "slack",
        name: "team",
        event_groups: ["post_failed"],
        url: "https://hooks.slack.com/services/T0000/B0000/abcdefgh",
      };
      const path = `/api/v1/workspaces/${at.workspace}/notification-targets/${id}`;
      return { act: as(at, path, { method: "PUT", body }), look: () => column(at, sql, [id]) };
    },
  },
];

async function endpointOf(at: Place, status: string): Promise<string> {
  const [row] = await at.world.rows(
    `INSERT INTO app.webhook_endpoints (workspace_id, url, event_types, status, secret_format_version,
       secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag,
       secret_wrapped_dek)
     VALUES ($1, 'https://hook.example.test/in', ARRAY[$2::text], $3, 1, 'k1', '\\x00', '\\x00', '\\x00',
       '\\x00', '\\x00', '\\x00')
     RETURNING id`,
    [at.workspace, SUBSCRIBABLE_EVENTS[0], status],
  );
  return String(row?.id);
}

// A row of the endpoint table: how it stands in the copy, what a person does, and how it must stand afterwards.
const endpointAct = (action: string, before: string, after: string, path: string, how: How): Act => ({
  action,
  kept: after,
  prepare: async (at) => {
    const id = await endpointOf(at, before);
    const sql = "SELECT status AS value FROM app.webhook_endpoints WHERE id = $1";
    const at_ = `/api/v1/workspaces/${at.workspace}/webhook-endpoints/${id}${path}`;
    const [row] = await at.world.rows("SELECT version FROM app.webhook_endpoints WHERE id = $1", [id]);
    const headers = { "if-match": `"${row?.version}"` };
    return { act: as(at, at_, { ...how, headers }), look: () => column(at, sql, [id]) };
  },
});

const OFF = "disabled_by_user";
const webhookActs: Act[] = [
  endpointAct("webhook_endpoint.disabled", "active", OFF, "", { method: "PATCH", body: { enabled: false } }),
  endpointAct("webhook_endpoint.reenabled", OFF, "active", "", { method: "PATCH", body: { enabled: true } }),
  endpointAct("webhook_endpoint.changed", "active", OFF, "", {
    method: "PATCH",
    body: { event_types: [SUBSCRIBABLE_EVENTS[1]] },
  }),
  endpointAct("webhook_endpoint.secret_rotated", "active", OFF, "/rotate-secret", { body: {} }),
];

const workspaceAt = (at: Place, what: string) =>
  column(at, `SELECT ${what} AS value FROM app.workspaces WHERE id = $1`, [at.workspace]);
const organizationAt = (at: Place, what: string) =>
  column(at, `SELECT ${what} AS value FROM app.organizations WHERE id = $1`, [at.organization]);

const workspaceActs: Act[] = [
  {
    action: "channel.disconnected",
    kept: "disconnected",
    prepare: async (at) => {
      const variant = await at.world.seed.post(at.workspace, 86_400);
      const [row] = await at.world.rows("SELECT channel_id AS id FROM app.post_variants WHERE id = $1", [
        variant,
      ]);
      const sql = "SELECT connection_state AS value FROM app.channels WHERE id = $1";
      const path = `/api/v1/workspaces/${at.workspace}/channels/${row?.id}/disconnect`;
      return { act: as(at, path, { body: {} }), look: () => column(at, sql, [row?.id]) };
    },
  },
  {
    action: "workspace.archived",
    kept: true,
    prepare: async (at) => ({
      act: as(at, `/api/v1/workspaces/${at.workspace}/archive`, { method: "POST" }),
      look: () => workspaceAt(at, "archived_at IS NOT NULL"),
    }),
  },
  {
    action: "workspace.restored",
    kept: false,
    prepare: async (at, live) => {
      await as(at, `/api/v1/workspaces/${at.workspace}/archive`, { method: "POST" })(live);
      return {
        act: as(at, `/api/v1/workspaces/${at.workspace}/unarchive`, { method: "POST" }),
        look: () => workspaceAt(at, "archived_at IS NOT NULL"),
      };
    },
  },
  {
    action: "portal.handed_links_off",
    kept: false,
    prepare: async (at, live) => {
      const path = `/api/v1/workspaces/${at.workspace}/portal/handed-links`;
      await as(at, path, { method: "PUT", body: { enabled: true } })(live);
      return {
        act: as(at, path, { method: "PUT", body: { enabled: false } }),
        look: () => workspaceAt(at, "portal_handed_links"),
      };
    },
  },
];

// The date of the first request is the one that counts, so the look compares with what the act left.
function requested(action: string, path: (at: Place) => string, read: typeof workspaceAt): Act {
  return {
    action,
    kept: "on its way since the first date",
    prepare: async (at) => {
      let first: unknown;
      return {
        act: async (live) => {
          await as(at, path(at), { body: { typed_name: "ls" } })(live);
          first = await read(at, "deletion_requested_at::text");
        },
        look: async () => {
          const now = await read(at, "deletion_requested_at::text");
          return now !== null && now === first ? "on its way since the first date" : now;
        },
      };
    },
  };
}

function takenBack(action: string, path: (at: Place) => string, read: typeof workspaceAt): Act {
  return {
    action,
    kept: null,
    prepare: async (at, live) => {
      await as(at, path(at), { body: { typed_name: "ls" } })(live);
      return {
        act: as(at, `${path(at)}/restore`, { method: "POST" }),
        look: () => read(at, "deletion_requested_at::text"),
      };
    },
  };
}

const workspaceDeletion = (at: Place) => `/api/v1/workspaces/${at.workspace}/deletion`;
const organizationDeletion = (at: Place) => `/api/v1/organizations/${at.organization}/deletion`;

const deletionActs: Act[] = [
  requested("workspace.deletion_requested", workspaceDeletion, workspaceAt),
  takenBack("workspace.deletion_restored", workspaceDeletion, workspaceAt),
  requested("organization.deletion_requested", organizationDeletion, organizationAt),
  takenBack("organization.deletion_restored", organizationDeletion, organizationAt),
];

/** An organization that requires single sign-on, seeded: a domain is verified by DNS, which no test has. */
async function ssoOf(at: Place): Promise<string> {
  const [domain] = await at.world.rows(
    `INSERT INTO app.organization_sso_domains (organization_id, domain, verified_at, last_reverified_at, enforced)
     VALUES ($1, $2, now(), now(), true) RETURNING id`,
    [at.organization, `${randomUUID().slice(0, 8)}.example.test`],
  );
  return String(domain?.id);
}

const ssoActs: Act[] = [
  {
    action: "sso.enforcement_changed",
    kept: false,
    prepare: async (at) => {
      const id = await ssoOf(at);
      const sql = "SELECT enforced AS value FROM app.organization_sso_domains WHERE id = $1";
      const path = `/api/v1/organizations/${at.organization}/sso/domains/${id}/enforcement`;
      return {
        act: as(at, path, { method: "PUT", body: { enforced: false } }),
        look: () => column(at, sql, [id]),
      };
    },
  },
  {
    action: "sso.break_glass_set",
    kept: false,
    prepare: async (at, live) => {
      const path = `/api/v1/organizations/${at.organization}/sso/break-glass/${at.owner.userId}`;
      await as(at, path, { method: "PUT", body: { on: true } })(live);
      const sql = `SELECT break_glass AS value FROM app.organization_members
        WHERE organization_id = $1 AND user_id = $2`;
      return {
        act: as(at, path, { method: "PUT", body: { on: false } }),
        look: () => column(at, sql, [at.organization, at.owner.userId]),
      };
    },
  },
];

// A client contact added through the API, turned off before the backup where the act turns them on again.
function contactAct(action: "disable" | "enable"): Act {
  return {
    action: `portal.contact_${action}d`,
    kept: action === "disable" ? "disabled" : "active",
    prepare: async (at, live) => {
      const contacts = `/api/v1/workspaces/${at.workspace}/portal/contacts`;
      const body = { email: `${randomUUID()}@example.test`, display_name: "A Client", locale: "en" };
      const made = await as(at, contacts, { body })(live);
      const path = `${contacts}/${(made.body.data as { id: string }).id}`;
      if (action === "enable") await as(at, `${path}/disable`, { method: "POST" })(live);
      return {
        act: as(at, `${path}/${action}`, { method: "POST" }),
        look: () =>
          column(at, "SELECT status AS value FROM app.portal_contacts WHERE workspace_id = $1", [
            at.workspace,
          ]),
      };
    },
  };
}

export const REPLAYED: readonly Act[] = [
  contactAct("disable"),
  contactAct("enable"),
  ...memberActs,
  ...keyActs,
  ...targetActs,
  ...webhookActs,
  ...workspaceActs,
  ...deletionActs,
  ...ssoActs,
];

/** A `name` act: `restore` must print it for the operator to look at. */
export type Named = { readonly action: string; readonly act: (at: Place, live: Running) => Promise<unknown> };

// The other four need an identity provider or a provider's app secret, so the row writes what the act writes: its
// audit row, through the function every act of theirs goes through.
const written = (action: string, ofOrganization: boolean): Named => ({
  action,
  act: (at) =>
    at.world.rows(
      "SELECT app.audit_append(NULL, $1, 'user', $2, $3, 'instance_setting', $4, $5, NULL, '{}')",
      [ofOrganization ? at.organization : null, at.owner.userId, action, randomUUID(), randomUUID()],
    ),
});

export const NAMED: readonly Named[] = [
  written("sso.provider_saved", true),
  written("sso.mapping_changed", true),
  written("approval.policy_saved", true),
  written("approval.policy_deactivated", true),
  written("instance.app_replaced", false),
  written("instance.social_provider_set", false),
  written("instance.setting_set", false),
  written("sso.session_lifetime_changed", true),
  // Stopped or deleted since the backup: the copy has them running again.
  written("channel.disabled", false),
  written("queue.paused", false),
  written("feed.paused", false),
  written("feed.deleted", false),
  written("recurrence.paused", false),
  written("recurrence.deleted", false),
  {
    action: "oauth.client_updated",
    act: async (at, live) => {
      const list = `/api/v1/workspaces/${at.workspace}/oauth-apps`;
      const body = { name: "Fixture app", redirect_uris: ["https://app.customer.example.test/cb"] };
      const made = await as(at, list, { body })(live);
      const id = (made.body.data as { client_id: string }).client_id;
      await as(at, `/api/v1/oauth-apps/${id}`, { method: "PATCH", body: { name: "Another name" } })(live);
    },
  },
];
