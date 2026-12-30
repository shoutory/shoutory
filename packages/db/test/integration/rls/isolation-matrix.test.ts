import { randomUUID } from "node:crypto";
import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../../src/testing/template.js";
import { type CallScene, plantCallScene, startCall } from "../../support/ai-call-seed.js";
import { plantAiKey, plantEntry, plantGrant } from "../../support/ai-seed.js";

const env = readTestEnv();

// Tenant tables are read from the catalog and each needs a registry entry below, so a new one fails this file by
// name. Settings are planted raw on purpose, so a context withTenant would refuse can be tried. `plain` keeps the
// migration's grants and `planted` adds write grants on every tenant table, so the policies alone must hold.
const OA = randomUUID();
const OB = randomUUID();
const WA = randomUUID();
const WB = randomUUID();
const WN = randomUUID();
const WI = randomUUID();
const UA = randomUUID();
const UB = randomUUID();

let viewerRole = "";
const BUILTIN = (key: string) => `(SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = '${key}')`;

interface Entry {
  key: string;
  a: string;
  b: string;
  seed: string[];
  insertForB: () => string;
  write?: {
    /** A no-op UPDATE of every column it names, so only the rows the policy admits are counted. */
    update: string;
    insertOwn: () => string;
    insertWs: string;
    changeWs: string;
    changeKey: string;
  };
}

const REGISTRY: Record<string, Entry> = {
  "app.organizations": {
    key: "id",
    a: OA,
    b: OB,
    seed: [
      `INSERT INTO app.organizations (id, name, slug, type) VALUES
         ('${OA}', 'org-a', 'org-a', 'team'), ('${OB}', 'org-b', 'org-b', 'team')`,
    ],
    insertForB: () => `INSERT INTO app.organizations (id, name, slug, type)
                 VALUES (gen_random_uuid(), 'org-new', 'org-new', 'team')`,
  },
  "app.organization_members": {
    key: "organization_id",
    a: OA,
    b: OB,
    seed: [
      `INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES
         ('${OA}', '${UA}', 'owner'), ('${OB}', '${UB}', 'owner')`,
    ],
    insertForB: () => `INSERT INTO app.organization_members (organization_id, user_id, org_role)
                 VALUES ('${OB}', '${UA}', 'member')`,
  },
  "app.organization_invitations": {
    key: "organization_id",
    a: OA,
    b: OB,
    seed: [
      `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, expires_at, invited_by)
         VALUES ('${OA}', 'org-inv-a@example.test', 'member', sha256(convert_to('${randomUUID()}', 'UTF8')),
           now() + interval '1 day', '${UA}'),
           ('${OB}', 'org-inv-b@example.test', 'member', sha256(convert_to('${randomUUID()}', 'UTF8')),
           now() + interval '1 day', '${UB}')`,
    ],
    insertForB:
      () => `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, expires_at, invited_by)
                 VALUES ('${OB}', 'org-inv-new@example.test', 'member', sha256(convert_to('${randomUUID()}', 'UTF8')),
                   now() + interval '1 day', '${UA}')`,
  },
  "app.sso_providers": {
    key: "organization_id",
    a: OA,
    b: OB,
    seed: [
      `INSERT INTO app.sso_providers (organization_id, issuer, client_id, secret_format_version, secret_key_id,
         secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
         SELECT o, 'https://idp-' || o || '.example.test', 'client-' || o, 1, 'k1', '\\x000000000000000000000000'::bytea,
           '\\x00'::bytea, '\\x00000000000000000000000000000000'::bytea, '\\x000000000000000000000000'::bytea,
           '\\x00000000000000000000000000000000'::bytea, decode(repeat('00', 32), 'hex')
         FROM (VALUES ('${OA}'::uuid), ('${OB}'::uuid)) AS v (o)`,
    ],
    insertForB:
      () => `INSERT INTO app.sso_providers (organization_id, issuer, client_id, secret_format_version,
         secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
       VALUES ('${OB}', 'https://second.example.test', 'c', 1, 'k1', '\\x000000000000000000000000'::bytea, '\\x00'::bytea,
         '\\x00000000000000000000000000000000'::bytea, '\\x000000000000000000000000'::bytea,
         '\\x00000000000000000000000000000000'::bytea, decode(repeat('00', 32), 'hex'))`,
  },
  "app.sso_identity": {
    key: "organization_id",
    a: OA,
    b: OB,
    seed: [
      `INSERT INTO app.sso_identity (issuer, sub, user_id, organization_id) VALUES
         ('https://idp-a.example.test', 'sub-a', '${UA}', '${OA}'), ('https://idp-b.example.test', 'sub-b', '${UB}', '${OB}')`,
    ],
    insertForB: () => `INSERT INTO app.sso_identity (issuer, sub, user_id, organization_id)
                 VALUES ('https://idp-b2.example.test', 'sub-b2', '${UA}', '${OB}')`,
  },
  "app.organization_sso_domains": {
    key: "organization_id",
    a: OA,
    b: OB,
    seed: [
      `INSERT INTO app.organization_sso_domains (organization_id, domain) VALUES
         ('${OA}', 'a.example.test'), ('${OB}', 'b.example.test')`,
    ],
    insertForB: () => `INSERT INTO app.organization_sso_domains (organization_id, domain)
                 VALUES ('${OB}', 'b2.example.test')`,
  },
  "app.sso_group_mappings": {
    key: "organization_id",
    a: OA,
    b: OB,
    seed: [
      `INSERT INTO app.sso_group_mappings (organization_id, idp_group, role_key) VALUES
         ('${OA}', 'staff', 'member'), ('${OB}', 'staff', 'member')`,
    ],
    insertForB: () => `INSERT INTO app.sso_group_mappings (organization_id, idp_group, role_key)
                 VALUES ('${OB}', 'ops', 'member')`,
  },
  "app.workspaces": {
    key: "id",
    a: WA,
    b: WB,
    seed: [
      `INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES
         ('${WA}', '${OA}', 'ws-a', 'ws-a'), ('${WB}', '${OB}', 'ws-b', 'ws-b'), ('${WN}', '${OA}', 'ws-n', 'ws-n')`,
    ],
    insertForB: () => `INSERT INTO app.workspaces (id, organization_id, name, slug)
                 VALUES (gen_random_uuid(), '${OB}', 'ws-new', 'ws-new')`,
    write: {
      update: "UPDATE app.workspaces SET name = name",
      insertOwn: () =>
        `INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ('${WI}', '${OA}', 'ws-i', 'ws-i')`,
      insertWs: WI,
      changeWs: WN,
      changeKey: WN,
    },
  },
  "app.roles": {
    key: "workspace_id",
    a: WA,
    b: WB,
    seed: [
      `INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES
         ('${WA}', 'custom-a', 'Custom A', '{posts.view}'), ('${WB}', 'custom-b', 'Custom B', '{posts.view}')`,
    ],
    insertForB: () => `INSERT INTO app.roles (workspace_id, key, name, permissions)
                 VALUES ('${WB}', 'custom-new', 'Custom new', '{posts.view}')`,
    write: {
      update: "UPDATE app.roles SET name = name",
      insertOwn: () =>
        `INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ('${WA}', 'custom-own', 'Own', '{posts.view}')`,
      insertWs: WA,
      changeWs: WA,
      changeKey: WA,
    },
  },
  "app.workspace_members": {
    key: "workspace_id",
    a: WA,
    b: WB,
    seed: [
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
         VALUES ('${WA}', '${UA}', ${BUILTIN("owner")}), ('${WB}', '${UB}', ${BUILTIN("owner")})`,
    ],
    insertForB: () => `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
                 VALUES ('${WB}', '${UA}', '${viewerRole}')`,
    write: {
      update: "UPDATE app.workspace_members SET status = status",
      insertOwn: () => `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
                  VALUES ('${WA}', '${UB}', '${viewerRole}')`,
      insertWs: WA,
      changeWs: WA,
      changeKey: WA,
    },
  },
};
const invitationRow = (workspace: string, email: string, user: string) =>
  `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, expires_at, invited_by)
   VALUES ('${workspace}', '${email}', ${BUILTIN("viewer")}, sha256(convert_to('${randomUUID()}', 'UTF8')),
     now() + interval '1 day', '${user}')`;
REGISTRY["app.invitations"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [invitationRow(WA, "inv-a@example.test", UA), invitationRow(WB, "inv-b@example.test", UB)],
  insertForB: () => invitationRow(WB, "inv-new@example.test", UA),
  write: {
    update: "UPDATE app.invitations SET email = email",
    insertOwn: () => invitationRow(WA, "inv-own@example.test", UA),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
// The audit log has no write policy at all: its rows come from definers, so only the read and planted-INSERT cases run.
const auditRow = (workspace: string, organization: string, hash: string) =>
  `INSERT INTO app.audit_logs (id, at, workspace_id, organization_id, actor_kind, actor_ref, action, resource_kind,
     resource_id, request_id, ip_hmac, metadata, prev_hash, hash)
   VALUES (gen_random_uuid(), now(), '${workspace}', '${organization}', 'user', '${UA}', 'post.created', 'post',
     '${randomUUID()}', 'req-matrix', NULL, '{}', decode(repeat('00', 32), 'hex'), decode(repeat('${hash}', 32), 'hex'))`;
REGISTRY["app.audit_logs"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [auditRow(WA, OA, "01"), auditRow(WB, OB, "02")],
  insertForB: () => auditRow(WB, OB, "03"),
};
// The request log is written by a definer only, like the audit log: the read and planted-INSERT cases run.
const requestLogRow = (workspace: string, request: string) =>
  `INSERT INTO app.api_request_log (workspace_id, principal_kind, principal_id, route, method, status, duration_ms,
     request_id)
   VALUES ('${workspace}', 'user', '${UA}', '/api/v1/matrix', 'GET', 200, 3, '${request}')`;
REGISTRY["app.api_request_log"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [requestLogRow(WA, "req-matrix-a"), requestLogRow(WB, "req-matrix-b")],
  insertForB: () => requestLogRow(WB, "req-matrix-new"),
};
// A key has no workspace column: it is shown only through a live reach row naming a workspace of the caller. Both
// tables are written by definers only, so the read and planted-INSERT cases run.
const KA = randomUUID();
const KB = randomUUID();
const apiKeyRow = (id: string, organization: string, publicId: string) =>
  `INSERT INTO app.api_keys (id, organization_id, public_id, secret_hmac, name, scopes, expires_at,
     created_by_actor_ref)
   VALUES ('${id}', '${organization}', '${publicId}', decode(repeat('ab', 32), 'hex'), 'matrix key', '{posts:read}',
     now() + interval '30 days', '${UA}')`;
REGISTRY["app.api_keys"] = {
  key: "organization_id",
  a: OA,
  b: OB,
  seed: [apiKeyRow(KA, OA, "MATRIXKEYAAAAAAA"), apiKeyRow(KB, OB, "MATRIXKEYBBBBBBB")],
  insertForB: () => apiKeyRow(randomUUID(), OB, "MATRIXKEYNEWNEWN"),
};
const keyReach = (key: string, organization: string, workspace: string) =>
  `INSERT INTO app.api_key_workspaces (api_key_id, organization_id, workspace_id)
   VALUES ('${key}', '${organization}', '${workspace}')`;
REGISTRY["app.api_key_workspaces"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [keyReach(KA, OA, WA), keyReach(KB, OB, WB)],
  insertForB: () => keyReach(KB, OB, WB),
};
const grantRow = (workspace: string, client: string) =>
  `INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
   VALUES ('${client}', '${UA}', '${workspace}', '{posts:read}')`;
REGISTRY["app.oauth_workspace_grants"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    `INSERT INTO auth.oauth_client (client_id, redirect_uris) VALUES ('matrix-client-1', '{https://client.example.test/cb}')`,
    grantRow(WA, "matrix-client-1"),
    grantRow(WB, "matrix-client-1"),
  ],
  insertForB: () => grantRow(WB, "matrix-client-1"),
};
const personRow = (workspace: string, user: string) =>
  `INSERT INTO app.agent_people (workspace_id, agent_id, user_id) VALUES ('${workspace}', uuidv7(), '${user}')`;
REGISTRY["app.agent_people"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [personRow(WA, UA), personRow(WB, UB)],
  insertForB: () => personRow(WB, UA),
};
const AGENT_POLICY_A = randomUUID();
const AGENT_POLICY_B = randomUUID();
const agentPolicyRow = (id: string, workspace: string, key: string) =>
  `INSERT INTO app.agent_policies (id, workspace_id, api_key_id, mode, daily_post_cap, allowed_kinds)
   VALUES ('${id}', '${workspace}', '${key}', 'bounded', 3, '{create_draft}')`;
REGISTRY["app.agent_policies"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [agentPolicyRow(AGENT_POLICY_A, WA, KA), agentPolicyRow(AGENT_POLICY_B, WB, KB)],
  insertForB: () => agentPolicyRow(randomUUID(), WB, KB),
};
const counterRow = (workspace: string, policy: string, day: string) =>
  `INSERT INTO app.agent_budget_counters (workspace_id, policy_id, day, posts_used)
   VALUES ('${workspace}', '${policy}', '${day}', 1)`;
REGISTRY["app.agent_budget_counters"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [counterRow(WA, AGENT_POLICY_A, "2026-01-01"), counterRow(WB, AGENT_POLICY_B, "2026-01-01")],
  insertForB: () => counterRow(WB, AGENT_POLICY_B, "2026-01-02"),
};
const CA = randomUUID();
const CB = randomUUID();
const channelRow = (id: string, workspace: string, account: string) =>
  `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name)
   VALUES ('${id}', '${workspace}', 'fixture-oauth', 'profile', '${account}', 'matrix channel')`;
REGISTRY["app.channels"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [channelRow(CA, WA, "acct-a"), channelRow(CB, WB, "acct-b")],
  insertForB: () => channelRow(randomUUID(), WB, "acct-new"),
  // The app role writes no channel column; the planted grants let the policies alone be tried. The snapshot and
  // cursor rows of a channel go with it (ON DELETE CASCADE), so deleting A's channels works.
  write: {
    update: "UPDATE app.channels SET nickname = nickname",
    insertOwn: () => channelRow(randomUUID(), WA, "acct-own"),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const snapshotRow = (channel: string, workspace: string, epoch: number) =>
  `INSERT INTO app.channel_capability_snapshots
     (workspace_id, channel_id, epoch, manifest_digest, api_version, capabilities, limits, observed_at)
   VALUES ('${workspace}', '${channel}', ${epoch}, 'digest-${epoch}', 'v1', '{}', '{}', now())`;
REGISTRY["app.channel_capability_snapshots"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [snapshotRow(CA, WA, 1), snapshotRow(CB, WB, 1)],
  insertForB: () => snapshotRow(CB, WB, 2),
  write: {
    update: "UPDATE app.channel_capability_snapshots SET api_version = api_version",
    insertOwn: () => snapshotRow(CA, WA, 2),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const cursorRow = (channel: string, workspace: string, stream: string) =>
  `INSERT INTO app.sync_cursors (workspace_id, channel_id, stream, cursor, synced_at, next_sync_at)
   VALUES ('${workspace}', '${channel}', '${stream}', 'c-1', now(), now())`;
REGISTRY["app.sync_cursors"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [cursorRow(CA, WA, "comments"), cursorRow(CB, WB, "comments")],
  insertForB: () => cursorRow(CB, WB, "mentions"),
  write: {
    update: "UPDATE app.sync_cursors SET cursor = cursor",
    insertOwn: () => cursorRow(CA, WA, "mentions"),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const MA = randomUUID();
const MB = randomUUID();
const assetRow = (id: string, workspace: string) =>
  // Ready, because a post names only a ready medium.
  `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, source, created_by, state, sha256)
   VALUES ('${id}', '${workspace}', 'ws/${workspace}/${id}/1/original', 'matrix.png', 'upload', '${UA}', 'ready',
     sha256(convert_to('${id}', 'UTF8')))`;
REGISTRY["app.media_assets"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [assetRow(MA, WA), assetRow(MB, WB)],
  insertForB: () => assetRow(randomUUID(), WB),
  write: {
    update: "UPDATE app.media_assets SET tags = tags",
    insertOwn: () => assetRow(randomUUID(), WA),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const derivativeRow = (asset: string, workspace: string, profile: string) =>
  `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state)
   VALUES ('${workspace}', '${asset}', '${profile}', 'ws/${workspace}/${asset}/1/${profile}', 'pending')`;
REGISTRY["app.media_derivatives"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [derivativeRow(MA, WA, "thumb"), derivativeRow(MB, WB, "thumb")],
  insertForB: () => derivativeRow(MB, WB, "other"),
  write: {
    update: "UPDATE app.media_derivatives SET error = error",
    insertOwn: () => derivativeRow(MA, WA, "other"),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const uploadRow = (asset: string, workspace: string) =>
  `INSERT INTO app.media_uploads (workspace_id, media_id, expires_at) VALUES ('${workspace}', '${asset}', now())`;
REGISTRY["app.media_uploads"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [uploadRow(MA, WA), uploadRow(MB, WB)],
  insertForB: () => uploadRow(MB, WB),
  write: {
    update: "UPDATE app.media_uploads SET part_size = part_size",
    insertOwn: () => uploadRow(MA, WA),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const linkRow = (asset: string, workspace: string) =>
  `INSERT INTO app.media_upload_links (workspace_id, media_id, token_hmac, caller_kind, caller_id, expires_at)
   VALUES ('${workspace}', '${asset}', sha256(convert_to('${randomUUID()}', 'UTF8')), 'api_key', '${randomUUID()}', now())`;
REGISTRY["app.media_upload_links"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [linkRow(MA, WA), linkRow(MB, WB)],
  insertForB: () => linkRow(MB, WB),
  write: {
    update: "UPDATE app.media_upload_links SET consumed_at = consumed_at",
    insertOwn: () => linkRow(MA, WA),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const PA = randomUUID();
const PB = randomUUID();
const postRow = (id: string, workspace: string) =>
  `INSERT INTO app.posts (id, workspace_id, author_kind, author_id) VALUES ('${id}', '${workspace}', 'user', '${UA}')`;
REGISTRY["app.posts"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [postRow(PA, WA), postRow(PB, WB)],
  insertForB: () => postRow(randomUUID(), WB),
  write: {
    update: "UPDATE app.posts SET status = status",
    insertOwn: () => postRow(randomUUID(), WA),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const versionRow = (post: string, workspace: string, number: number) =>
  `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
   VALUES ('${workspace}', '${post}', ${number}, 'save', '{"draft":{"variants":[]}}', decode(repeat('00', 32), 'hex'),
     '${UA}')`;
REGISTRY["app.post_versions"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [versionRow(PA, WA, 1), versionRow(PB, WB, 1)],
  insertForB: () => versionRow(PB, WB, 2),
};
const VA = randomUUID();
const VB = randomUUID();
const variantRow = (id: string, post: string, channel: string, workspace: string, locale: string | null) =>
  `INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, locale)
   VALUES ('${id}', '${workspace}', '${post}', '${channel}', ${locale === null ? "NULL" : `'${locale}'`})`;
REGISTRY["app.post_variants"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [variantRow(VA, PA, CA, WA, null), variantRow(VB, PB, CB, WB, null)],
  insertForB: () => variantRow(randomUUID(), PB, CB, WB, "ar"),
  write: {
    update: "UPDATE app.post_variants SET text = text",
    insertOwn: () => variantRow(randomUUID(), PA, CA, WA, "fr"),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const postMediaRow = (variant: string, media: string, workspace: string, position: number) =>
  `INSERT INTO app.post_media (workspace_id, variant_id, position, media_id)
   VALUES ('${workspace}', '${variant}', ${position}, '${media}')`;
REGISTRY["app.post_media"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [postMediaRow(VA, MA, WA, 0), postMediaRow(VB, MB, WB, 0)],
  insertForB: () => postMediaRow(VB, MB, WB, 1),
  write: {
    update: "UPDATE app.post_media SET alt_text = alt_text",
    insertOwn: () => postMediaRow(VA, MA, WA, 1),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const keyRow = (workspace: string) =>
  `INSERT INTO app.idempotency_keys (workspace_id, principal_kind, principal_id, key, request_hash, expires_at)
   VALUES ('${workspace}', 'user', '${UA}', 'matrix-${randomUUID()}', decode(repeat('01', 32), 'hex'),
     now() + interval '1 day')`;
REGISTRY["app.idempotency_keys"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [keyRow(WA), keyRow(WB)],
  insertForB: () => keyRow(WB),
  write: {
    update: "UPDATE app.idempotency_keys SET state = state",
    insertOwn: () => keyRow(WA),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
// The reservations and the transition table have no select policy, so they are not tenant tables here. A second
// operation of A is a terminal `missed` one, which holds no target slot.
const OPA = randomUUID();
const OPB = randomUUID();
const opRow = (id: string, workspace: string, variant: string, channel: string, state: string) =>
  `INSERT INTO app.operations (id, workspace_id, variant_id, channel_id, provider_id, queue, kind, state, last_actor,
     due_at, lateness_deadline, idempotency_marker, requested_by)
   VALUES ('${id}', '${workspace}', '${variant}', '${channel}', 'fixture-oauth', 'publish.fixture-oauth', 'publish',
     '${state}', 'S', now(), now() + interval '2 hours', 'matrix-${id}', '${UA}')`;
REGISTRY["app.operations"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [opRow(OPA, WA, VA, CA, "pending"), opRow(OPB, WB, VB, CB, "pending")],
  insertForB: () => opRow(randomUUID(), WB, VB, CB, "missed"),
  write: {
    update: "UPDATE app.operations SET effect = effect",
    insertOwn: () => opRow(randomUUID(), WA, VA, CA, "missed"),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const opMediaRow = (operation: string, media: string, workspace: string, position: number) =>
  `INSERT INTO app.operation_media (workspace_id, operation_id, position, media_id, derivative_sha256)
   VALUES ('${workspace}', '${operation}', ${position}, '${media}', decode(repeat('ab', 32), 'hex'))`;
REGISTRY["app.operation_media"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [opMediaRow(OPA, MA, WA, 0), opMediaRow(OPB, MB, WB, 0)],
  insertForB: () => opMediaRow(OPB, MB, WB, 1),
  write: {
    update: "UPDATE app.operation_media SET pull_url_expires_at = pull_url_expires_at",
    insertOwn: () => opMediaRow(OPA, MA, WA, 1),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const attemptRow = (operation: string, workspace: string, number: number) =>
  `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect)
   VALUES ('${workspace}', '${operation}', ${number}, 'commit', 0, 'none')`;
REGISTRY["app.operation_attempts"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [attemptRow(OPA, WA, 1), attemptRow(OPB, WB, 1)],
  insertForB: () => attemptRow(OPB, WB, 2),
};
const evidenceRow = (operation: string, workspace: string) =>
  `INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, source)
   VALUES ('${workspace}', '${operation}', 'accepted', 'receipt', 'matrix')`;
REGISTRY["app.operation_evidence"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [evidenceRow(OPA, WA), evidenceRow(OPB, WB)],
  insertForB: () => evidenceRow(OPB, WB),
};
const resolutionRow = (operation: string, workspace: string) =>
  `INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor)
   VALUES ('${workspace}', '${operation}', 'dismiss', '${UA}')`;
REGISTRY["app.operation_resolutions"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [resolutionRow(OPA, WA), resolutionRow(OPB, WB)],
  insertForB: () => resolutionRow(OPB, WB),
};
const noticeRow = (workspace: string) =>
  `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level)
   VALUES ('${workspace}', '${UA}', 'token_expiry', '${randomUUID()}', '7d')`;
REGISTRY["app.notifications"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [noticeRow(WA), noticeRow(WB)],
  insertForB: () => noticeRow(WB),
};
const exportRow = (workspace: string) =>
  `INSERT INTO app.audit_exports (workspace_id, requested_by, from_day, to_day, state, lease_expires_at, created_at)
   VALUES ('${workspace}', '${UA}', '2026-01-01', '2026-01-02', 'failed', now(), now())`;
REGISTRY["app.audit_exports"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [exportRow(WA), exportRow(WB)],
  insertForB: () => exportRow(WB),
};
const QA = randomUUID();
const QB = randomUUID();
const queueRow = (id: string, workspace: string, name: string) =>
  `INSERT INTO app.queues (id, workspace_id, name, tz) VALUES ('${id}', '${workspace}', '${name}', 'Europe/Berlin')`;
REGISTRY["app.queues"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [queueRow(QA, WA, "queue-a"), queueRow(QB, WB, "queue-b")],
  insertForB: () => queueRow(randomUUID(), WB, "queue-b2"),
  write: {
    update: "UPDATE app.queues SET name = name",
    insertOwn: () => queueRow(randomUUID(), WA, "queue-a2"),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const queueChannelRow = (queue: string, channel: string, workspace: string) =>
  `INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ('${workspace}', '${queue}', '${channel}')`;
REGISTRY["app.queue_channels"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [queueChannelRow(QA, CA, WA), queueChannelRow(QB, CB, WB)],
  insertForB: () => queueChannelRow(QB, CB, WB),
};
const queueSlotRow = (queue: string, workspace: string, weekday: number) =>
  `INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time) VALUES ('${workspace}', '${queue}', ${weekday}, '09:00')`;
REGISTRY["app.queue_slots"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [queueSlotRow(QA, WA, 1), queueSlotRow(QB, WB, 1)],
  insertForB: () => queueSlotRow(QB, WB, 2),
};
const claimRow = (queue: string, post: string, workspace: string, at: string) =>
  `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ('${workspace}', '${queue}', '${at}', '${post}')`;
REGISTRY["app.queue_slot_claims"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [claimRow(QA, PA, WA, "2099-01-05T08:00:00Z"), claimRow(QB, PB, WB, "2099-01-05T08:00:00Z")],
  insertForB: () => claimRow(QB, PB, WB, "2099-01-06T08:00:00Z"),
};
const undoRow = (post: string, workspace: string) =>
  `INSERT INTO app.post_undo (workspace_id, post_id, expires_at, targets, waiting, drafted)
   VALUES ('${workspace}', '${post}', now(), '{}', '{}', false)`;
REGISTRY["app.post_undo"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [undoRow(PA, WA), undoRow(PB, WB)],
  insertForB: () => undoRow(PB, WB),
};
const unitRow = (post: string, policy: string, workspace: string) =>
  `INSERT INTO app.agent_post_units (workspace_id, post_id, policy_id, day)
   VALUES ('${workspace}', '${post}', '${policy}', '2099-01-05')`;
REGISTRY["app.agent_post_units"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [unitRow(PA, AGENT_POLICY_A, WA), unitRow(PB, AGENT_POLICY_B, WB)],
  insertForB: () => unitRow(PB, AGENT_POLICY_B, WB),
};
const RULE_A = randomUUID();
const RULE_B = randomUUID();
// Two rules of one template and time must differ in their text, so each row repeats every other day.
let ruleNo = 0;
const ruleRow = (id: string, workspace: string, post: string, user: string, name: string) =>
  `INSERT INTO app.recurrence_rules (id, workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
   VALUES ('${id}', '${workspace}', '${post}', '${name}', 'FREQ=DAILY;INTERVAL=${++ruleNo}', '09:00', 'Europe/Berlin', '2099-01-05', '${user}')`;
REGISTRY["app.recurrence_rules"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [ruleRow(RULE_A, WA, PA, UA, "rule-a"), ruleRow(RULE_B, WB, PB, UB, "rule-b")],
  insertForB: () => ruleRow(randomUUID(), WB, PB, UB, "rule-b2"),
  write: {
    update: "UPDATE app.recurrence_rules SET name = name",
    insertOwn: () => ruleRow(randomUUID(), WA, PA, UA, "rule-a2"),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const LABEL_A = randomUUID();
const LABEL_B = randomUUID();
const labelRow = (id: string, workspace: string, name: string) =>
  `INSERT INTO app.labels (id, workspace_id, name, colour) VALUES ('${id}', '${workspace}', '${name}', 'blue')`;
REGISTRY["app.labels"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [labelRow(LABEL_A, WA, "label-a"), labelRow(LABEL_B, WB, "label-b")],
  insertForB: () => labelRow(randomUUID(), WB, "label-b2"),
  write: {
    update: "UPDATE app.labels SET name = name",
    insertOwn: () => labelRow(randomUUID(), WA, "label-a2"),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const campaignRow = (workspace: string, name: string) =>
  `INSERT INTO app.campaigns (workspace_id, name, colour) VALUES ('${workspace}', '${name}', 'green')`;
REGISTRY["app.campaigns"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [campaignRow(WA, "campaign-a"), campaignRow(WB, "campaign-b")],
  insertForB: () => campaignRow(WB, "campaign-b2"),
  write: {
    update: "UPDATE app.campaigns SET name = name",
    insertOwn: () => campaignRow(WA, "campaign-a2"),
    insertWs: WA,
    changeWs: WA,
    changeKey: WA,
  },
};
const postLabelRow = (workspace: string, post: string, label: string) =>
  `INSERT INTO app.post_labels (workspace_id, post_id, label_id) VALUES ('${workspace}', '${post}', '${label}')`;
REGISTRY["app.post_labels"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [postLabelRow(WA, PA, LABEL_A), postLabelRow(WB, PB, LABEL_B)],
  insertForB: () => postLabelRow(WB, PB, LABEL_B),
};
const JOB_A = randomUUID();
const JOB_B = randomUUID();
const jobRow = (id: string, workspace: string, user: string, digest: string) =>
  `INSERT INTO app.import_jobs (id, workspace_id, created_by, file_name, file_sha256)
   VALUES ('${id}', '${workspace}', '${user}', 'posts.csv', sha256('${digest}'::bytea))`;
REGISTRY["app.import_jobs"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [jobRow(JOB_A, WA, UA, "job-a"), jobRow(JOB_B, WB, UB, "job-b")],
  insertForB: () => jobRow(randomUUID(), WB, UB, "job-b2"),
};
const importRowRow = (workspace: string, job: string, rowNo: number) =>
  `INSERT INTO app.import_rows (workspace_id, job_id, row_no, raw) VALUES ('${workspace}', '${job}', ${rowNo}, '{}')`;
REGISTRY["app.import_rows"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [importRowRow(WA, JOB_A, 1), importRowRow(WB, JOB_B, 1)],
  insertForB: () => importRowRow(WB, JOB_B, 2),
};
const importMediaRow = (workspace: string, job: string, medium: string, digest: string) =>
  `INSERT INTO app.import_media (workspace_id, job_id, url_sha256, media_id)
   VALUES ('${workspace}', '${job}', sha256('${digest}'::bytea), '${medium}')`;
REGISTRY["app.import_media"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [importMediaRow(WA, JOB_A, MA, "link-a"), importMediaRow(WB, JOB_B, MB, "link-b")],
  insertForB: () => importMediaRow(WB, JOB_B, MB, "link-b2"),
};
const FEED_A = randomUUID();
const FEED_B = randomUUID();
const feedRow = (id: string, workspace: string, user: string, url: string) =>
  `INSERT INTO app.rss_feeds (id, workspace_id, url, created_by) VALUES ('${id}', '${workspace}', '${url}', '${user}')`;
REGISTRY["app.rss_feeds"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    feedRow(FEED_A, WA, UA, "https://a.example.test/rss"),
    feedRow(FEED_B, WB, UB, "https://b.example.test/rss"),
  ],
  insertForB: () => feedRow(randomUUID(), WB, UB, "https://b2.example.test/rss"),
};
const feedChannelRow = (workspace: string, feed: string, channel: string) =>
  `INSERT INTO app.rss_feed_channels (workspace_id, feed_id, channel_id) VALUES ('${workspace}', '${feed}', '${channel}')`;
REGISTRY["app.rss_feed_channels"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [feedChannelRow(WA, FEED_A, CA), feedChannelRow(WB, FEED_B, CB)],
  insertForB: () => feedChannelRow(WB, FEED_B, CB),
};
const feedItemRow = (workspace: string, feed: string, label: string) =>
  `INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash) VALUES ('${workspace}', '${feed}', sha256('${label}'::bytea))`;
REGISTRY["app.rss_items"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [feedItemRow(WA, FEED_A, "item-a"), feedItemRow(WB, FEED_B, "item-b")],
  insertForB: () => feedItemRow(WB, FEED_B, "item-b2"),
};
const POOL_A = randomUUID();
const POOL_B = randomUUID();
const poolRow = (id: string, workspace: string, queue: string, user: string) =>
  `INSERT INTO app.evergreen_pools (id, workspace_id, queue_id, min_gap_days, created_by)
   VALUES ('${id}', '${workspace}', '${queue}', 30, '${user}')`;
REGISTRY["app.evergreen_pools"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [poolRow(POOL_A, WA, QA, UA), poolRow(POOL_B, WB, QB, UB)],
  insertForB: () => poolRow(randomUUID(), WB, QB, UB),
};
const poolItemRow = (workspace: string, pool: string, post: string) =>
  `INSERT INTO app.evergreen_items (workspace_id, pool_id, post_id, source_version_id, last_used_at)
   VALUES ('${workspace}', '${pool}', '${post}',
     (SELECT id FROM app.post_versions WHERE workspace_id = '${workspace}' AND post_id = '${post}' AND version_no = 1), now())`;
REGISTRY["app.evergreen_items"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [poolItemRow(WA, POOL_A, PA), poolItemRow(WB, POOL_B, PB)],
  insertForB: () => poolItemRow(WB, POOL_B, PB),
};
const commentRow = (workspace: string, post: string) =>
  `INSERT INTO app.content_comments (workspace_id, post_id, version_id, author_kind, author_id, body)
   VALUES ('${workspace}', '${post}',
     (SELECT id FROM app.post_versions WHERE workspace_id = '${workspace}' AND post_id = '${post}' AND version_no = 1),
     'member', '${UA}', 'looks good')`;
REGISTRY["app.content_comments"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [commentRow(WA, PA), commentRow(WB, PB)],
  insertForB: () => commentRow(WB, PB),
};
const CONTACT_A = randomUUID();
const CONTACT_B = randomUUID();
const contactRow = (id: string, workspace: string, email: string) =>
  `INSERT INTO app.portal_contacts (id, workspace_id, email) VALUES ('${id}', '${workspace}', '${email}')`;
REGISTRY["app.portal_contacts"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    contactRow(CONTACT_A, WA, "client-a@example.test"),
    contactRow(CONTACT_B, WB, "client-b@example.test"),
  ],
  insertForB: () => contactRow(randomUUID(), WB, "client-b2@example.test"),
};
const identityRow = (workspace: string, contact: string) =>
  `INSERT INTO app.portal_contact_identities (workspace_id, portal_contact_id, claimed_name, claimed_email)
   VALUES ('${workspace}', '${contact}', 'A Client', 'client@example.test')`;
REGISTRY["app.portal_contact_identities"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [identityRow(WA, CONTACT_A), identityRow(WB, CONTACT_B)],
  insertForB: () => identityRow(WB, CONTACT_B),
};
const PORTAL_GRANT_A = randomUUID();
const PORTAL_GRANT_B = randomUUID();
const portalGrantRow = (id: string, workspace: string, contact: string, user: string) =>
  `INSERT INTO app.portal_grants (id, workspace_id, portal_contact_id, scope, created_by, token_hash)
   VALUES ('${id}', '${workspace}', '${contact}', 'items', '${user}', sha256(convert_to('${randomUUID()}', 'UTF8')))`;
REGISTRY["app.portal_grants"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    portalGrantRow(PORTAL_GRANT_A, WA, CONTACT_A, UA),
    portalGrantRow(PORTAL_GRANT_B, WB, CONTACT_B, UB),
  ],
  insertForB: () => portalGrantRow(randomUUID(), WB, CONTACT_B, UB),
};
const reviewItemRow = (workspace: string, grant: string, post: string) =>
  `INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
   VALUES ('${workspace}', '${grant}', '${post}',
     (SELECT id FROM app.post_versions WHERE workspace_id = '${workspace}' AND post_id = '${post}' AND version_no = 1),
     now() + interval '1 day')`;
REGISTRY["app.client_review_items"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [reviewItemRow(WA, PORTAL_GRANT_A, PA), reviewItemRow(WB, PORTAL_GRANT_B, PB)],
  insertForB: () => reviewItemRow(WB, PORTAL_GRANT_B, PB),
};
const DECISION_A = randomUUID();
const DECISION_B = randomUUID();
const decisionIpRow = (workspace: string, decision: string) =>
  `INSERT INTO app.portal_decision_ips (decision_id, workspace_id, ip, ip_hmac)
   VALUES ('${decision}', '${workspace}', '\\x7f000001', sha256(convert_to('${randomUUID()}', 'UTF8')))`;
REGISTRY["app.portal_decision_ips"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [decisionIpRow(WA, DECISION_A), decisionIpRow(WB, DECISION_B)],
  insertForB: () => decisionIpRow(WB, DECISION_B),
};
const SHARE_LINK_A = randomUUID();
const SHARE_LINK_B = randomUUID();
const shareLinkRow = (id: string, workspace: string, user: string) =>
  `INSERT INTO app.share_links (id, workspace_id, kind, token_hash, created_by)
   VALUES ('${id}', '${workspace}', 'preview', sha256(convert_to('${randomUUID()}', 'UTF8')), '${user}')`;
REGISTRY["app.share_links"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [shareLinkRow(SHARE_LINK_A, WA, UA), shareLinkRow(SHARE_LINK_B, WB, UB)],
  insertForB: () => shareLinkRow(randomUUID(), WB, UB),
};
const shareItemRow = (workspace: string, link: string, post: string) =>
  `INSERT INTO app.share_link_items (workspace_id, link_id, post_id, version_id)
   VALUES ('${workspace}', '${link}', '${post}',
     (SELECT id FROM app.post_versions WHERE workspace_id = '${workspace}' AND post_id = '${post}' AND version_no = 1))`;
REGISTRY["app.share_link_items"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [shareItemRow(WA, SHARE_LINK_A, PA), shareItemRow(WB, SHARE_LINK_B, PB)],
  insertForB: () => shareItemRow(WB, SHARE_LINK_B, PB),
};
// A connect link with its fact row or its device row, made by one statement so a row for another workspace needs no
// link planted first.
const connectChild = (table: "share_link_connect" | "share_link_devices", workspace: string, user: string) =>
  `WITH made AS (
     INSERT INTO app.share_links (workspace_id, kind, token_hash, created_by)
     VALUES ('${workspace}', 'connect', sha256(convert_to('${randomUUID()}', 'UTF8')), '${user}') RETURNING id)
   INSERT INTO app.${table} (workspace_id, link_id, ${table === "share_link_connect" ? "provider_id" : "device_cookie_hash"})
   SELECT '${workspace}', made.id, ${
     table === "share_link_connect" ? "'fixture_oauth'" : `sha256(convert_to('${randomUUID()}', 'UTF8'))`
   } FROM made`;
for (const table of ["share_link_connect", "share_link_devices"] as const) {
  REGISTRY[`app.${table}`] = {
    key: "workspace_id",
    a: WA,
    b: WB,
    seed: [connectChild(table, WA, UA), connectChild(table, WB, UB)],
    insertForB: () => connectChild(table, WB, UB),
  };
}
const APPROVAL_POLICY_A = randomUUID();
const APPROVAL_POLICY_B = randomUUID();
const APPROVAL_STEP_A = randomUUID();
const APPROVAL_STEP_B = randomUUID();
const approvalPolicyRow = (id: string, workspace: string) =>
  `INSERT INTO app.approval_policies (id, workspace_id) VALUES ('${id}', '${workspace}')`;
REGISTRY["app.approval_policies"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [approvalPolicyRow(APPROVAL_POLICY_A, WA), approvalPolicyRow(APPROVAL_POLICY_B, WB)],
  insertForB: () => approvalPolicyRow(randomUUID(), WB),
};
const approvalStepRow = (id: string, workspace: string, policy: string, stepNo: number) =>
  `INSERT INTO app.approval_policy_steps (id, workspace_id, policy_id, step_no, kind, min_approvals)
   VALUES ('${id}', '${workspace}', '${policy}', ${stepNo}, 'members', 1)`;
REGISTRY["app.approval_policy_steps"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    approvalStepRow(APPROVAL_STEP_A, WA, APPROVAL_POLICY_A, 1),
    approvalStepRow(APPROVAL_STEP_B, WB, APPROVAL_POLICY_B, 1),
  ],
  insertForB: () => approvalStepRow(randomUUID(), WB, APPROVAL_POLICY_B, 2),
};
const approverRow = (workspace: string, step: string, user: string) =>
  `INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ('${workspace}', '${step}', '${user}')`;
REGISTRY["app.approval_step_approvers"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [approverRow(WA, APPROVAL_STEP_A, UA), approverRow(WB, APPROVAL_STEP_B, UB)],
  insertForB: () => approverRow(WB, APPROVAL_STEP_B, UB),
};
const stepContactRow = (workspace: string, step: string, contact: string) =>
  `INSERT INTO app.approval_step_portal_contacts (workspace_id, step_id, portal_contact_id)
   VALUES ('${workspace}', '${step}', '${contact}')`;
REGISTRY["app.approval_step_portal_contacts"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [stepContactRow(WA, APPROVAL_STEP_A, CONTACT_A), stepContactRow(WB, APPROVAL_STEP_B, CONTACT_B)],
  insertForB: () => stepContactRow(WB, APPROVAL_STEP_B, CONTACT_B),
};
const APPROVAL_REQUEST_A = randomUUID();
const APPROVAL_REQUEST_B = randomUUID();
const approvalRequestRow = (id: string, workspace: string, post: string, policy: string, kind: string) =>
  `INSERT INTO app.approval_requests (id, workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
     variant_fingerprints, requested_by)
   VALUES ('${id}', '${workspace}', '${post}',
     (SELECT id FROM app.post_versions WHERE workspace_id = '${workspace}' AND post_id = '${post}' AND version_no = 1),
     '${kind}', '${policy}', 1, '[]', '{}', '${UA}')`;
REGISTRY["app.approval_requests"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    approvalRequestRow(APPROVAL_REQUEST_A, WA, PA, APPROVAL_POLICY_A, "publish"),
    approvalRequestRow(APPROVAL_REQUEST_B, WB, PB, APPROVAL_POLICY_B, "publish"),
  ],
  insertForB: () => approvalRequestRow(randomUUID(), WB, PB, APPROVAL_POLICY_B, "delete"),
};
const approvalDecisionRow = (workspace: string, request: string, cycle: number, id = randomUUID()) =>
  `INSERT INTO app.approval_decisions (id, workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
   VALUES ('${id}', '${workspace}', '${request}', 1, 'member', '${UA}', 'approve', ${cycle})`;
REGISTRY["app.approval_decisions"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    approvalDecisionRow(WA, APPROVAL_REQUEST_A, 0, DECISION_A),
    approvalDecisionRow(WB, APPROVAL_REQUEST_B, 0, DECISION_B),
  ],
  insertForB: () => approvalDecisionRow(WB, APPROVAL_REQUEST_B, 1),
};
const approvalGrantRow = (workspace: string, variant: string, request: string, kind: string) =>
  `INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
   VALUES ('${workspace}', '${variant}', '${request}', '${kind}', 'matrix-fingerprint', 'matrix-digest')`;
REGISTRY["app.approval_grants"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    approvalGrantRow(WA, VA, APPROVAL_REQUEST_A, "publish"),
    approvalGrantRow(WB, VB, APPROVAL_REQUEST_B, "publish"),
  ],
  insertForB: () => approvalGrantRow(WB, VB, APPROVAL_REQUEST_B, "edit"),
};
const SNIPPET_A = randomUUID();
const SNIPPET_B = randomUUID();
const snippetRow = (id: string, workspace: string, user: string, name: string) =>
  `INSERT INTO app.snippets (id, workspace_id, kind, name, body, created_by)
   VALUES ('${id}', '${workspace}', 'snippet', '${name}', 'body', '${user}')`;
REGISTRY["app.snippets"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [snippetRow(SNIPPET_A, WA, UA, "snippet-a"), snippetRow(SNIPPET_B, WB, UB, "snippet-b")],
  insertForB: () => snippetRow(randomUUID(), WB, UB, "snippet-b2"),
};
const groupRow = (workspace: string, user: string, name: string) =>
  `INSERT INTO app.hashtag_groups (workspace_id, name, tags, created_by)
   VALUES ('${workspace}', '${name}', ARRAY['launch'], '${user}')`;
REGISTRY["app.hashtag_groups"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [groupRow(WA, UA, "group-a"), groupRow(WB, UB, "group-b")],
  insertForB: () => groupRow(WB, UB, "group-b2"),
};
const templateRow = (workspace: string, user: string, name: string) =>
  `INSERT INTO app.templates (workspace_id, name, snapshot, created_by)
   VALUES ('${workspace}', '${name}', '{"variants": []}'::jsonb, '${user}')`;
REGISTRY["app.templates"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [templateRow(WA, UA, "template-a"), templateRow(WB, UB, "template-b")],
  insertForB: () => templateRow(WB, UB, "template-b2"),
};
const IDEA_A = randomUUID();
const IDEA_B = randomUUID();
const ideaRow = (id: string, workspace: string, user: string) =>
  `INSERT INTO app.ideas (id, workspace_id, title, created_by) VALUES ('${id}', '${workspace}', 'idea', '${user}')`;
REGISTRY["app.ideas"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [ideaRow(IDEA_A, WA, UA), ideaRow(IDEA_B, WB, UB)],
  insertForB: () => ideaRow(randomUUID(), WB, UB),
};
const ideaPostRow = (workspace: string, idea: string, post: string) =>
  `INSERT INTO app.idea_posts (workspace_id, idea_id, post_id) VALUES ('${workspace}', '${idea}', '${post}')`;
REGISTRY["app.idea_posts"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [ideaPostRow(WA, IDEA_A, PA), ideaPostRow(WB, IDEA_B, PB)],
  insertForB: () => ideaPostRow(WB, IDEA_B, PB),
};
const cacheRow = (workspace: string, channel: string, user: string) =>
  `INSERT INTO app.mention_cache (workspace_id, channel_id, provider_user_id, handle)
   VALUES ('${workspace}', '${channel}', '${user}', 'handle')`;
REGISTRY["app.mention_cache"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [cacheRow(WA, CA, "user-a"), cacheRow(WB, CB, "user-b")],
  insertForB: () => cacheRow(WB, CB, "user-b2"),
};
const presetRow = (workspace: string, user: string, name: string) =>
  `INSERT INTO app.utm_presets (workspace_id, name, source, medium, campaign, created_by)
   VALUES ('${workspace}', '${name}', 'news', 'email', 'launch', '${user}')`;
REGISTRY["app.organization_branding"] = {
  key: "organization_id",
  a: OA,
  b: OB,
  seed: [
    `INSERT INTO app.organization_branding (organization_id, product_name) VALUES
       ('${OA}', 'brand-a'), ('${OB}', 'brand-b')`,
  ],
  insertForB: () =>
    `INSERT INTO app.organization_branding (organization_id, product_name) VALUES ('${OB}', 'brand-b2')`,
};
REGISTRY["app.workspace_branding"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [`INSERT INTO app.workspace_branding (workspace_id) VALUES ('${WA}'), ('${WB}')`],
  insertForB: () => `INSERT INTO app.workspace_branding (workspace_id) VALUES ('${WB}')`,
};
REGISTRY["app.workspace_notes"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    `INSERT INTO app.workspace_notes (workspace_id, body) VALUES ('${WA}', 'notes-a'), ('${WB}', 'notes-b')`,
  ],
  insertForB: () => `INSERT INTO app.workspace_notes (workspace_id, body) VALUES ('${WB}', 'notes-b2')`,
};
REGISTRY["app.brand_kits"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [`INSERT INTO app.brand_kits (workspace_id) VALUES ('${WA}'), ('${WB}')`],
  insertForB: () => `INSERT INTO app.brand_kits (workspace_id) VALUES ('${WB}')`,
};
REGISTRY["app.utm_presets"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [presetRow(WA, UA, "preset-a"), presetRow(WB, UB, "preset-b")],
  insertForB: () => presetRow(WB, UB, "preset-b2"),
};
const configRow = (workspace: string, user: string) =>
  `INSERT INTO app.link_shortener_configs (workspace_id, endpoint, url_field, key_format_version, key_key_id, key_iv,
     key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag, key_wrapped_dek, created_by)
   VALUES ('${workspace}', 'https://sho.example.test/s', 'link_field', 1, 'k1', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00',
     '${user}')`;
REGISTRY["app.link_shortener_configs"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [configRow(WA, UA), configRow(WB, UB)],
  insertForB: () => configRow(WB, UB).replace("'https://sho.example.test/s'", "'https://sho.example.test/t'"),
};
const shortRow = (workspace: string, post: string, variant: string, url: string) =>
  `INSERT INTO app.short_links (workspace_id, post_id, variant_id, original, shortened)
   VALUES ('${workspace}', '${post}', '${variant}', '${url}', 'https://sho.example.test/x')`;
REGISTRY["app.short_links"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [shortRow(WA, PA, VA, "https://a.example.test/1"), shortRow(WB, PB, VB, "https://b.example.test/1")],
  insertForB: () => shortRow(WB, PB, VB, "https://b.example.test/2"),
};
const memberOf = (workspace: string, user: string) =>
  `(SELECT id FROM app.workspace_members WHERE workspace_id = '${workspace}' AND user_id = '${user}')`;
const preferenceRow = (workspace: string, user: string, group: string) =>
  `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
   VALUES ('${workspace}', ${memberOf(workspace, user)}, '${group}', 'email', false)`;
REGISTRY["app.notification_preferences"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [preferenceRow(WA, UA, "post_failed"), preferenceRow(WB, UB, "post_failed")],
  insertForB: () => preferenceRow(WB, UB, "post_missed"),
};
const digestRow = (workspace: string, user: string, day: number) =>
  `INSERT INTO app.digest_runs (workspace_id, member_id, period_start, period_end, snapshot)
   VALUES ('${workspace}', ${memberOf(workspace, user)}, now() - interval '${day + 1} days',
     now() - interval '${day} days', pg_current_snapshot())`;
REGISTRY["app.digest_runs"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [digestRow(WA, UA, 1), digestRow(WB, UB, 1)],
  insertForB: () => digestRow(WB, UB, 3),
};
const TA = randomUUID();
const TB = randomUUID();
const targetRow = (id: string, workspace: string, name: string) =>
  `INSERT INTO app.notification_targets (id, workspace_id, kind, name, event_groups, secret_format_version,
     secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
   VALUES ('${id}', '${workspace}', 'slack', '${name}', ARRAY['post_failed'], 1, 'k1', '\\x00', '\\x00', '\\x00',
     '\\x00', '\\x00', '\\x00')`;
REGISTRY["app.notification_targets"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [targetRow(TA, WA, "target-a"), targetRow(TB, WB, "target-b")],
  insertForB: () => targetRow(randomUUID(), WB, "target-b2"),
};
const HA = randomUUID();
const HB = randomUUID();
const endpointRow = (id: string, workspace: string) =>
  `INSERT INTO app.webhook_endpoints (id, workspace_id, url, event_types, secret_format_version, secret_key_id,
     secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
   VALUES ('${id}', '${workspace}', 'https://hooks.example.test/in', ARRAY['operation.published'], 1, 'k1', '\\x00',
     '\\x00', '\\x00', '\\x00', '\\x00', '\\x00')`;
REGISTRY["app.webhook_endpoints"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [endpointRow(HA, WA), endpointRow(HB, WB)],
  insertForB: () => endpointRow(randomUUID(), WB),
};
const sequenceRow = (workspace: string, endpoint: string) =>
  `INSERT INTO app.webhook_endpoint_sequences (workspace_id, endpoint_id) VALUES ('${workspace}', '${endpoint}')`;
REGISTRY["app.webhook_endpoint_sequences"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [sequenceRow(WA, HA), sequenceRow(WB, HB)],
  insertForB: () => sequenceRow(WB, HB),
};
const webhookAttemptRow = (workspace: string, endpoint: string) =>
  `INSERT INTO app.webhook_deliveries (event_created_at, workspace_id, endpoint_id, event_id, event_type, version,
     sequence, data, next_attempt_at)
   VALUES (now(), '${workspace}', '${endpoint}', '${randomUUID()}', 'post.created', 1, 1, '{}', now())`;
REGISTRY["app.webhook_deliveries"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [webhookAttemptRow(WA, HA), webhookAttemptRow(WB, HB)],
  insertForB: () => webhookAttemptRow(WB, HB),
};
const deliveryRow = (workspace: string, target: string) =>
  `INSERT INTO app.notification_deliveries (workspace_id, target_id, source_outbox_id, kind, subject_id, level)
   VALUES ('${workspace}', '${target}', gen_random_uuid(), 'operation_failed', gen_random_uuid(), 'failed')`;
REGISTRY["app.notification_deliveries"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [deliveryRow(WA, TA), deliveryRow(WB, TB)],
  insertForB: () => deliveryRow(WB, TB),
};
const hostRow = (organization: string, user: string, host = "matrix.example.test") =>
  `INSERT INTO app.ai_host_allowlist (organization_id, provider_kind, scheme, host, port, base_path, created_by)
   VALUES ('${organization}', 'openai_compatible', 'https', '${host}', 443, '/v1', '${user}')`;
REGISTRY["app.ai_host_allowlist"] = {
  key: "organization_id",
  a: OA,
  b: OB,
  seed: [hostRow(OA, UA), hostRow(OB, UB)],
  insertForB: () => hostRow(OB, UB, "matrix-new.example.test"),
};
const aiKeyRow = (organization: string, workspace: string | null, user: string, kind: string) =>
  `INSERT INTO app.ai_credentials (scope, organization_id, workspace_id, provider_kind, label, last4, generation,
     key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag,
     key_wrapped_dek, created_by)
   VALUES (${workspace ? `'workspace', '${organization}', '${workspace}'` : `'org', '${organization}', NULL`},
     '${kind}', 'matrix', '0001', 1, 1, 'k1', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00', '${user}')`;
REGISTRY["app.ai_credentials"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [
    aiKeyRow(OA, WA, UA, "openai"),
    aiKeyRow(OB, WB, UB, "openai"),
    aiKeyRow(OA, null, UA, "anthropic"),
    aiKeyRow(OB, null, UB, "anthropic"),
  ],
  insertForB: () => aiKeyRow(OB, WB, UB, "groq"),
};
// A link names the organization's shared key.
const aiLinkRow = (organization: string, workspace: string, user: string) =>
  `INSERT INTO app.ai_credential_workspaces (organization_id, credential_id, workspace_id, granted_by)
   SELECT organization_id, id, '${workspace}', '${user}' FROM app.ai_credentials
   WHERE organization_id = '${organization}' AND scope = 'org'`;
REGISTRY["app.ai_credential_workspaces"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [aiLinkRow(OA, WA, UA), aiLinkRow(OB, WB, UB)],
  // Given as values: a select of B's key returns nothing to A, and nothing inserted is no refusal.
  insertForB:
    () => `INSERT INTO app.ai_credential_workspaces (organization_id, credential_id, workspace_id, granted_by)
                 VALUES ('${OB}', gen_random_uuid(), '${WB}', '${UB}')`,
};
const aiSettingsRow = (workspace: string) =>
  `INSERT INTO app.workspace_ai_settings (workspace_id) VALUES ('${workspace}')`;
REGISTRY["app.workspace_ai_settings"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [aiSettingsRow(WA), aiSettingsRow(WB)],
  insertForB: () => aiSettingsRow(WB),
};
const aiCounterRow = (workspace: string, day: string) =>
  `INSERT INTO app.ai_workspace_counters (workspace_id, day) VALUES ('${workspace}', '${day}')`;
REGISTRY["app.ai_workspace_counters"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [aiCounterRow(WA, "2026-01-01"), aiCounterRow(WB, "2026-01-01")],
  insertForB: () => aiCounterRow(WB, "2026-01-02"),
};
const aiKeyNoticeRow = (organization: string, workspace: string) =>
  `INSERT INTO app.ai_key_notices (organization_id, workspace_id, credential_id, generation)
   SELECT organization_id, '${workspace}', id, 1 FROM app.ai_credentials
    WHERE organization_id = '${organization}' AND scope = 'org'`;
REGISTRY["app.ai_key_notices"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [aiKeyNoticeRow(OA, WA), aiKeyNoticeRow(OB, WB)],
  // The other side's key is hidden from a caller, so the row names one that no policy has to show.
  insertForB: () =>
    `INSERT INTO app.ai_key_notices (organization_id, workspace_id, credential_id, generation)
     VALUES ('${OB}', '${WB}', gen_random_uuid(), 1)`,
};
const aiCallRow = (organization: string, workspace: string) =>
  `INSERT INTO app.ai_calls (id, organization_id, workspace_id, key_source, purpose, provider_kind, model, day,
     reserved_credits, lease_until)
   VALUES (gen_random_uuid(), '${organization}', '${workspace}', 'workspace', 'rewrite', 'openai', 'matrix',
     '2026-01-01', 1, clock_timestamp())`;
REGISTRY["app.ai_calls"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [aiCallRow(OA, WA), aiCallRow(OB, WB)],
  insertForB: () => aiCallRow(OB, WB),
};
const aiGenerationRow = (workspace: string) =>
  `INSERT INTO app.ai_generations (workspace_id, ai_call_id, purpose, client_request_id, prompt_hash)
   VALUES ('${workspace}', gen_random_uuid(), 'rewrite', gen_random_uuid(), sha256('matrix'))`;
REGISTRY["app.ai_generations"] = {
  key: "workspace_id",
  a: WA,
  b: WB,
  seed: [aiGenerationRow(WA), aiGenerationRow(WB)],
  insertForB: () => aiGenerationRow(WB),
};
const LEDGER_PARENTS = new Set(["app.channels", "app.posts", "app.post_variants", "app.media_assets"]);
const TABLES = Object.keys(REGISTRY);
const WRITABLE = TABLES.filter((table) => REGISTRY[table]?.write);

type Settings = Record<string, string>;
const contextA: Settings = {
  "app.organization_id": OA,
  "app.workspace_ids": `{${WA}}`,
  "app.write_workspace_id": WA,
  "app.principal_kind": "user",
  "app.principal_id": UA,
};
const writingTo = (workspace: string): Settings => ({
  ...contextA,
  "app.workspace_ids": `{${WA},${workspace}}`,
  "app.write_workspace_id": workspace,
});

const HOSTILE: [string, Settings | undefined][] = [
  ["a missing context", undefined],
  ["an empty context", { "app.organization_id": "", "app.workspace_ids": "", "app.write_workspace_id": "" }],
  [
    "a forged context",
    {
      "app.organization_id": "not-a-uuid",
      "app.workspace_ids": `{${WA},forged}`,
      "app.write_workspace_id": `${WA}; DROP TABLE app.roles`,
      "app.principal_kind": "user",
    },
  ],
  ["a portal principal", { ...contextA, "app.principal_kind": "portal" }],
  [
    "an organization context without a workspace",
    { "app.organization_id": OA, "app.principal_kind": "user" },
  ],
];

async function inTransaction(pool: Pool, settings: Settings, sql: string, before?: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [name, value] of Object.entries(settings)) {
      await client.query("SELECT set_config($1, $2, true)", [name, value]);
    }
    if (before) await client.query(before);
    return await client.query(sql);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

// Parents first: the tables that others point at.
const SEED_ORDER = [
  "app.organizations",
  "app.organization_members",
  "app.organization_invitations",
  "app.sso_providers",
  "app.sso_identity",
  "app.organization_sso_domains",
  "app.sso_group_mappings",
  "app.workspaces",
  "app.organization_branding",
  "app.workspace_branding",
  "app.workspace_notes",
  "app.brand_kits",
  "app.roles",
  "app.workspace_members",
  "app.invitations",
  "app.audit_logs",
  "app.api_request_log",
  "app.api_keys",
  "app.api_key_workspaces",
  "app.oauth_workspace_grants",
  "app.agent_policies",
  "app.agent_budget_counters",
  "app.agent_people",
  "app.channels",
  "app.channel_capability_snapshots",
  "app.sync_cursors",
  "app.media_assets",
  "app.media_derivatives",
  "app.media_uploads",
  "app.media_upload_links",
  "app.posts",
  "app.post_versions",
  "app.post_variants",
  "app.post_media",
  "app.queues",
  "app.queue_channels",
  "app.queue_slots",
  "app.queue_slot_claims",
  "app.post_undo",
  "app.agent_post_units",
  "app.recurrence_rules",
  "app.labels",
  "app.campaigns",
  "app.post_labels",
  "app.import_jobs",
  "app.import_rows",
  "app.import_media",
  "app.rss_feeds",
  "app.rss_feed_channels",
  "app.rss_items",
  "app.evergreen_pools",
  "app.evergreen_items",
  "app.approval_policies",
  "app.approval_policy_steps",
  "app.approval_step_approvers",
  "app.portal_contacts",
  "app.portal_contact_identities",
  "app.portal_grants",
  "app.client_review_items",
  "app.approval_step_portal_contacts",
  "app.approval_requests",
  "app.approval_decisions",
  "app.portal_decision_ips",
  "app.approval_grants",
  "app.content_comments",
  "app.share_links",
  "app.share_link_items",
  "app.share_link_connect",
  "app.share_link_devices",
  "app.snippets",
  "app.hashtag_groups",
  "app.templates",
  "app.ideas",
  "app.idea_posts",
  "app.mention_cache",
  "app.utm_presets",
  "app.link_shortener_configs",
  "app.short_links",
  "app.notification_preferences",
  "app.digest_runs",
  "app.notification_targets",
  "app.webhook_endpoints",
  "app.webhook_endpoint_sequences",
  "app.webhook_deliveries",
  "app.notification_deliveries",
  "app.ai_host_allowlist",
  "app.ai_credentials",
  "app.ai_credential_workspaces",
  "app.workspace_ai_settings",
  "app.ai_workspace_counters",
  "app.ai_calls",
  "app.ai_generations",
  "app.ai_key_notices",
  "app.idempotency_keys",
  "app.operations",
  "app.operation_media",
  "app.operation_attempts",
  "app.operation_evidence",
  "app.operation_resolutions",
  "app.notifications",
  "app.audit_exports",
];

async function seed(admin: Client): Promise<void> {
  await admin.query(
    `INSERT INTO auth."user" (id, name, email) VALUES
       ('${UA}', 'matrix-a', 'matrix-a@example.test'), ('${UB}', 'matrix-b', 'matrix-b@example.test')`,
  );
  for (const table of SEED_ORDER) for (const sql of REGISTRY[table]?.seed ?? []) await admin.query(sql);
  const viewer = await admin.query("SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer'");
  viewerRole = viewer.rows[0].id;
}

let plain: TestDatabase;
let planted: TestDatabase;
beforeAll(async () => {
  for (const withGrants of [false, true]) {
    const db = await cloneTemplate(env, inject("shoutoryTemplate"));
    await withAdminClient(env, db.name, async (admin) => {
      await seed(admin);
      // The idempotency keys, decision addresses, company identities, group mappings, upload links, AI answers and what
      // was told about a refused AI key carry no runtime read grant (runtime-grants.test.ts, sso-isolation.test.ts); the
      // matrix plants the read so its policies are the thing under test.
      await admin.query(
        `GRANT SELECT ON app.idempotency_keys, app.portal_decision_ips, app.share_link_devices,
           app.sso_identity, app.sso_group_mappings, app.media_upload_links, app.agent_people,
           app.ai_generations, app.ai_key_notices TO shoutory_app`,
      );
      if (withGrants)
        await admin.query(`GRANT INSERT, UPDATE, DELETE ON ${TABLES.join(", ")} TO shoutory_app`);
    });
    if (withGrants) planted = db;
    else plain = db;
  }
});
afterAll(async () => {
  await Promise.all([plain?.drop(), planted?.drop()]);
});

const plainApp = () => plain.pool("app");
const plantedApp = () => planted.pool("app");

async function tenantTables(pool: Pool): Promise<string[]> {
  const found = await pool.query(
    `SELECT DISTINCT c.oid::regclass::text AS name FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
     WHERE c.relnamespace = 'app'::regnamespace AND NOT c.relispartition AND p.polname IN ('w_select', 'o_select')`,
  );
  return found.rows.map((row) => row.name as string).sort();
}

describe("tenant tables", () => {
  it("the catalog lists at least 3 tenant tables and every one is registered", async () => {
    const listed = await tenantTables(plain.pool("owner"));
    expect(listed.length).toBeGreaterThanOrEqual(3);
    expect(listed).toEqual([...TABLES].sort());
  });
});

describe("A sees zero rows of B in every tenant table", () => {
  it.each(TABLES)("%s: SELECT of B's rows returns 0 rows (RLS)", async (table) => {
    const entry = REGISTRY[table] as Entry;
    const sql = `SELECT 1 FROM ${table} WHERE ${entry.key} = '${entry.b}'`;
    expect((await inTransaction(plainApp(), contextA, sql)).rows).toHaveLength(0);
  });

  it.each(TABLES)("%s: A reads its own rows (positive control)", async (table) => {
    const entry = REGISTRY[table] as Entry;
    const sql = `SELECT 1 FROM ${table} WHERE ${entry.key} = '${entry.a}'`;
    expect((await inTransaction(plainApp(), contextA, sql)).rows.length).toBeGreaterThanOrEqual(1);
  });

  it("A reads the five built-in roles", async () => {
    const sql = "SELECT count(*)::int AS n FROM app.roles WHERE workspace_id IS NULL";
    expect((await inTransaction(plainApp(), contextA, sql)).rows[0].n).toBe(5);
  });
});

describe("planted write grants: the policies alone keep A out of B", () => {
  it.each(TABLES)("%s: INSERT for B is refused with 42501 (RLS)", async (table) => {
    const run = inTransaction(plantedApp(), contextA, (REGISTRY[table] as Entry).insertForB());
    await expect(run).rejects.toMatchObject({ code: "42501" });
  });

  // A workspace table refuses the move by WITH CHECK. An organization table has no write policy at all, so its
  // refusal is the missing policy and is covered by the planted-grant INSERT above.
  it.each(WRITABLE)("%s: moving A's own row to B is refused (RLS)", async (table) => {
    const entry = REGISTRY[table] as Entry;
    const sql = `UPDATE ${table} SET ${entry.key} = '${entry.b}' WHERE ${entry.key} = '${entry.a}'`;
    await expect(inTransaction(plantedApp(), contextA, sql)).rejects.toMatchObject({ code: "42501" });
  });

  it.each(WRITABLE)("%s: UPDATE of B's rows touches 0 rows (RLS)", async (table) => {
    const entry = REGISTRY[table] as Entry;
    const sql = `${entry.write?.update} WHERE ${entry.key} = '${entry.b}'`;
    expect((await inTransaction(plantedApp(), contextA, sql)).rowCount).toBe(0);
  });

  it.each(TABLES)("%s: DELETE of B's rows touches 0 rows (RLS)", async (table) => {
    const entry = REGISTRY[table] as Entry;
    const sql = `DELETE FROM ${table} WHERE ${entry.key} = '${entry.b}'`;
    expect((await inTransaction(plantedApp(), contextA, sql)).rowCount).toBe(0);
  });
});

// The positive control of the write policies: if they refused every write, the cases above would pass for nothing.
describe("planted write grants: A changes its own rows", () => {
  it.each(WRITABLE)("%s: INSERT into A succeeds", async (table) => {
    const write = (REGISTRY[table] as Entry).write as NonNullable<Entry["write"]>;
    const run = await inTransaction(plantedApp(), writingTo(write.insertWs), write.insertOwn());
    expect(run.rowCount).toBe(1);
  });

  it.each(WRITABLE)("%s: UPDATE of A's own row touches 1 row", async (table) => {
    const entry = REGISTRY[table] as Entry;
    const write = entry.write as NonNullable<Entry["write"]>;
    const sql = `${write.update} WHERE ${entry.key} = '${write.changeKey}'`;
    expect((await inTransaction(plantedApp(), writingTo(write.changeWs), sql)).rowCount).toBe(1);
  });

  it.each(WRITABLE)("%s: DELETE of A's own row touches 1 row", async (table) => {
    const entry = REGISTRY[table] as Entry;
    const write = entry.write as NonNullable<Entry["write"]>;
    const sql = `DELETE FROM ${table} WHERE ${entry.key} = '${write.changeKey}'`;
    // A variant, a channel or a medium with an operation cannot be deleted: the operations of the workspace go first.
    // A post that a rule names as its template cannot be deleted either, so the rules go first.
    const first = [
      LEDGER_PARENTS.has(table) ? `DELETE FROM app.operations WHERE workspace_id = '${write.changeWs}'` : "",
      table === "app.posts"
        ? `DELETE FROM app.recurrence_rules WHERE workspace_id = '${write.changeWs}'`
        : "",
    ].filter(Boolean);
    const before = first.length > 0 ? first.join("; ") : undefined;
    expect((await inTransaction(plantedApp(), writingTo(write.changeWs), sql, before)).rowCount).toBe(1);
  });
});

describe("planted write grants: built-in roles and hostile contexts", () => {
  it.each([
    [
      "INSERT",
      "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES (NULL, 'forged', 'F', '{}')",
      "refused",
    ],
    ["UPDATE", "UPDATE app.roles SET name = 'forged' WHERE workspace_id IS NULL", 0],
    ["DELETE", "DELETE FROM app.roles WHERE workspace_id IS NULL", 0],
  ] as const)("a built-in role cannot be changed by shoutory_app: %s", async (_verb, sql, expected) => {
    const run = inTransaction(plantedApp(), contextA, sql);
    if (expected === "refused") await expect(run).rejects.toMatchObject({ code: "42501" });
    else expect((await run).rowCount).toBe(expected);
  });

  // Only the tables with write policies: an organization table refuses every write for having none, whatever the
  // context, so its answer here would not depend on the context.
  it.each(HOSTILE.flatMap(([title, settings]) => WRITABLE.map((table) => [title, settings, table] as const)))(
    "%s changes nothing in %s",
    async (_title, settings, table) => {
      const entry = REGISTRY[table] as Entry;
      const insert = inTransaction(
        plantedApp(),
        settings ?? {},
        entry.insertForB().replace(entry.b, entry.a),
      );
      await expect(insert).rejects.toMatchObject({ code: "42501" });
      const update = `${entry.write?.update} WHERE true`;
      expect((await inTransaction(plantedApp(), settings ?? {}, update)).rowCount).toBe(0);
      expect((await inTransaction(plantedApp(), settings ?? {}, `DELETE FROM ${table}`)).rowCount).toBe(0);
    },
  );
});

// A database of its own, so a seed that fails here fails this row alone.
async function seedAiKeys(admin: Client): Promise<void> {
  await seed(admin);
  for (const [organization, workspace, user] of [
    [OA, WA, UA],
    [OB, WB, UB],
  ] as const) {
    const entry = await plantEntry(admin, organization, user);
    const own = { organization, user, kind: "openai_compatible", entry };
    await plantAiKey(admin, { ...own, scope: "workspace", workspace });
    const shared = await plantAiKey(admin, { ...own, scope: "org" });
    await plantGrant(admin, { organization, key: shared, workspace, user });
  }
}

const AI_TABLES = [
  { table: "app.ai_credentials", key: "organization_id", own: "workspace_id" },
  { table: "app.ai_credential_workspaces", key: "workspace_id", own: "workspace_id" },
  { table: "app.ai_host_allowlist", key: "organization_id", own: "organization_id" },
] as const;

/** A database with both organizations' keys, with write grants added, so the policies alone must hold. */
async function withAiKeys(
  prepare: (admin: Client) => Promise<void>,
  check: (app: Pool) => Promise<void>,
): Promise<void> {
  const db = await cloneTemplate(env, inject("shoutoryTemplate"));
  try {
    await withAdminClient(env, db.name, async (admin) => {
      await seedAiKeys(admin);
      await prepare(admin);
      await admin.query(
        `GRANT INSERT, UPDATE, DELETE ON ${AI_TABLES.map((one) => one.table).join(", ")} TO shoutory_app`,
      );
    });
    await check(db.pool("app"));
  } finally {
    await db.drop();
  }
}

// A second workspace of organization A, held by a person with no role in the organization.
const WA2 = randomUUID();
const PERSON = randomUUID();
const besideContext: Settings = {
  "app.organization_id": OA,
  "app.workspace_ids": `{${WA2}}`,
  "app.write_workspace_id": WA2,
  "app.principal_kind": "user",
  "app.principal_id": PERSON,
};

async function seedBeside(admin: Client): Promise<void> {
  await admin.query(
    `INSERT INTO auth."user" (id, name, email) VALUES ($1, 'beside', 'beside@example.test')`,
    [PERSON],
  );
  await admin.query("INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)", [
    WA2,
    OA,
    "matrix-beside",
  ]);
  await admin.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, ${BUILTIN("owner")})`,
    [WA2, PERSON],
  );
  await plantAiKey(admin, { scope: "workspace", organization: OA, workspace: WA2, user: PERSON });
}

const BESIDE_WRITES = [
  `INSERT INTO app.ai_credentials (scope, organization_id, workspace_id, provider_kind, label, last4, generation,
     key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag,
     key_wrapped_dek, created_by)
   VALUES ('workspace', '${OA}', '${WA}', 'groq', 'x', '0001', 1, 1, 'k1', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00',
     '\\x00', '${PERSON}')`,
  `INSERT INTO app.ai_credential_workspaces (organization_id, credential_id, workspace_id, granted_by)
   SELECT organization_id, id, '${WA}', '${PERSON}' FROM app.ai_credentials WHERE workspace_id = '${WA2}'`,
];

describe("two workspaces of one organization and their keys", () => {
  it("a person with no organization role reads and writes nothing of the other workspace's keys and links", async () => {
    await withAiKeys(seedBeside, async (app) => {
      const run = (sql: string) => inTransaction(app, besideContext, sql);
      expect((await run("SELECT workspace_id FROM app.ai_credentials")).rows).toEqual([
        { workspace_id: WA2 },
      ]);
      expect((await run("SELECT 1 FROM app.ai_credential_workspaces")).rows).toEqual([]);
      for (const table of ["app.ai_credentials", "app.ai_credential_workspaces"]) {
        const theirs = `WHERE workspace_id = '${WA}'`;
        expect((await run(`UPDATE ${table} SET workspace_id = workspace_id ${theirs}`)).rowCount, table).toBe(
          0,
        );
        expect((await run(`DELETE FROM ${table} ${theirs}`)).rowCount, table).toBe(0);
      }
      for (const write of BESIDE_WRITES) await expect(run(write)).rejects.toMatchObject({ code: "42501" });
    });
  });
});

describe("the AI key tables", () => {
  it("another workspace and another organization read and write nothing of keys, links, entries", async () => {
    await withAiKeys(
      async () => undefined,
      async (app) => {
        const ids = { organization_id: [OA, OB], workspace_id: [WA, WB] } as const;
        for (const { table, key, own } of AI_TABLES) {
          const theirs = `${key} = '${ids[key][1]}'`;
          const mine = `${own} = '${ids[own][0]}'`;
          const run = (sql: string) => inTransaction(app, contextA, sql);
          expect((await run(`SELECT 1 FROM ${table} WHERE ${theirs}`)).rows, table).toEqual([]);
          expect((await run(`SELECT 1 FROM ${table} WHERE ${mine}`)).rows.length, table).toBeGreaterThan(0);
          expect((await run(`UPDATE ${table} SET ${key} = ${key} WHERE ${theirs}`)).rowCount, table).toBe(0);
          expect((await run(`DELETE FROM ${table} WHERE ${theirs}`)).rowCount, table).toBe(0);
        }
        const stolen = `INSERT INTO app.ai_host_allowlist (organization_id, provider_kind, scheme, host, port, base_path,
         created_by) VALUES ('${OB}', 'openai_compatible', 'https', 'other.example.test', 443, '/v1', '${UA}')`;
        await expect(inTransaction(app, contextA, stolen)).rejects.toMatchObject({ code: "42501" });
      },
    );
  });
});

describe("empty, forged and missing context reads nothing", () => {
  it.each(HOSTILE.flatMap(([title, settings]) => TABLES.map((table) => [title, settings, table] as const)))(
    "%s reads 0 rows of %s",
    async (_title, settings, table) => {
      const sql = `SELECT count(*)::int AS n FROM ${table}`;
      const counted = await inTransaction(plainApp(), settings ?? {}, sql);
      // An organization context alone still reads its organization tables: O is keyed on the organization.
      const orgOnly = settings?.["app.organization_id"] === OA && settings["app.principal_kind"] === "user";
      const orgTable =
        table === "app.organizations" ||
        table === "app.organization_members" ||
        table === "app.organization_invitations" ||
        table === "app.sso_providers" ||
        table === "app.sso_identity" ||
        table === "app.organization_sso_domains" ||
        table === "app.sso_group_mappings" ||
        table === "app.organization_branding";
      expect(counted.rows[0].n).toBe(orgOnly && orgTable ? 1 : 0);
    },
  );
});

const AI_CALL_TABLES = ["app.ai_calls", "app.ai_workspace_counters", "app.workspace_ai_settings"];

const settingsOf = (s: CallScene, user: string): Settings => ({
  "app.organization_id": s.org,
  "app.workspace_ids": `{${s.ws}}`,
  "app.write_workspace_id": s.ws,
  "app.principal_kind": "user",
  "app.principal_id": user,
});

/** Two workspaces with one open call each, then write grants, so the policies and definers alone must hold. */
async function withAiCalls(
  check: (app: Pool, mine: CallScene, theirs: CallScene, call: string) => Promise<void>,
): Promise<void> {
  const db = await cloneTemplate(env, inject("shoutoryTemplate"));
  try {
    const calls = [randomUUID(), randomUUID()] as const;
    const scenes = await withAdminClient(env, db.name, async (admin) => {
      const made = [await plantCallScene(admin), await plantCallScene(admin)] as const;
      for (const [at, s] of made.entries()) {
        await admin.query("BEGIN");
        for (const [name, value] of Object.entries(settingsOf(s, s.ada))) {
          await admin.query("SELECT set_config($1, $2, true)", [name, value]);
        }
        await admin.query(...startCall(s, 1_000, calls[at]));
        await admin.query("COMMIT");
      }
      await admin.query(`GRANT INSERT, UPDATE, DELETE ON ${AI_CALL_TABLES.join(", ")} TO shoutory_app`);
      return made;
    });
    await check(db.pool("app"), scenes[0], scenes[1], calls[0]);
  } finally {
    await db.drop();
  }
}

describe("the AI call, counter and setting rows", () => {
  it("another workspace reads and changes none of them, and a portal reads none", async () => {
    await withAiCalls(async (app, mine, theirs) => {
      const run = (sql: string, settings = settingsOf(mine, mine.owner)) => inTransaction(app, settings, sql);
      const portal = { ...settingsOf(mine, mine.owner), "app.principal_kind": "portal" };
      for (const table of AI_CALL_TABLES) {
        const own = `SELECT 1 FROM ${table} WHERE workspace_id = '${mine.ws}'`;
        const other = `WHERE workspace_id = '${theirs.ws}'`;
        expect((await run(own)).rows.length, table).toBeGreaterThan(0);
        expect((await run(`SELECT 1 FROM ${table} ${other}`)).rows, table).toEqual([]);
        expect((await run(`UPDATE ${table} SET workspace_id = workspace_id ${other}`)).rowCount, table).toBe(
          0,
        );
        expect((await run(`DELETE FROM ${table} ${other}`)).rowCount, table).toBe(0);
        for (const settings of [portal, {}]) {
          expect((await run(`SELECT 1 FROM ${table}`, settings)).rows, table).toEqual([]);
        }
      }
    });
  });

  it("a person cannot book or release another's call", async () => {
    await withAiCalls(async (app, mine, theirs, call) => {
      const book = `SELECT app.ai_call_book('${call}', 1, 1, 1, NULL)`;
      const release = `SELECT app.ai_call_release('${call}', 'rejected_key')`;
      for (const settings of [settingsOf(mine, mine.ben), settingsOf(theirs, theirs.ada)]) {
        for (const sql of [book, release]) {
          await expect(inTransaction(app, settings, sql)).rejects.toMatchObject({
            message: expect.stringContaining("ai_call: refused"),
          });
        }
      }
      await inTransaction(app, settingsOf(mine, mine.ada), book);
    });
  });
});
