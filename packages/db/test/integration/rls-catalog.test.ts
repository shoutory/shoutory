import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { definerGrants, definerPolicies } from "../support/definer-policies.js";

const env = readTestEnv();

const HELPERS = [
  "ws_ids",
  "write_ws",
  "org",
  "job_purpose",
  "principal_kind",
  "service_kind",
  "principal_id",
  "portal_grant_id",
  "portal_link_kind",
] as const;
const PINNED = [...HELPERS, "apply_rls_template"] as const;
const POLICY_ROLES = ["shoutory_owner", "shoutory_app", "shoutory_worker", "shoutory_definer"];

// A NULL ACL means the default, which for a function is EXECUTE to PUBLIC plus the owner.
const GRANTEES = `
  SELECT p.proname, coalesce(r.rolname, 'PUBLIC') AS grantee
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  LEFT JOIN pg_roles r ON r.oid = a.grantee
  WHERE n.nspname = $1 AND a.privilege_type = 'EXECUTE'`;

function useOwnerPool(): () => Pool {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
  });
  afterAll(() => db.drop());
  return () => db.pool("owner");
}

describe("row security catalog: PUBLIC", () => {
  const owner = useOwnerPool();

  it("no function in schema auth grants EXECUTE to PUBLIC", async () => {
    const open = await owner().query(`${GRANTEES} AND r.rolname IS NULL`, ["auth"]);
    expect(open.rows).toEqual([]);
  });

  it("a function the owner creates without any REVOKE has no PUBLIC EXECUTE", async () => {
    await owner().query("CREATE FUNCTION app.probe_default_acl() RETURNS int LANGUAGE sql AS 'SELECT 1'");
    try {
      const found = await owner().query(`${GRANTEES} AND p.proname = 'probe_default_acl'`, ["app"]);
      expect(found.rows.map((row) => row.grantee)).toEqual(["shoutory_owner"]);
    } finally {
      await owner().query("DROP FUNCTION app.probe_default_acl()");
    }
  });
});

describe("row security catalog: helpers", () => {
  const owner = useOwnerPool();

  it.each(PINNED)("%s pins search_path to pg_catalog, pg_temp and nothing else", async (name) => {
    const found = await owner().query(
      "SELECT proconfig FROM pg_proc WHERE pronamespace = 'app'::regnamespace AND proname = $1",
      [name],
    );
    expect(found.rows).toEqual([{ proconfig: ["search_path=pg_catalog, pg_temp"] }]);
  });

  it.each(HELPERS)("%s is STABLE and not SECURITY DEFINER", async (name) => {
    const found = await owner().query(
      "SELECT provolatile, prosecdef FROM pg_proc WHERE pronamespace = 'app'::regnamespace AND proname = $1",
      [name],
    );
    expect(found.rows).toEqual([{ provolatile: "s", prosecdef: false }]);
  });

  it.each(HELPERS)("%s is executable by exactly the owner, app, worker and definer roles", async (name) => {
    const found = await owner().query(`${GRANTEES} AND p.proname = $2`, ["app", name]);
    expect(found.rows.map((row) => row.grantee).sort()).toEqual([...POLICY_ROLES].sort());
  });
});

describe("row security catalog: search functions and privileges", () => {
  const owner = useOwnerPool();

  it.each(["search_fold", "variant_search_text"])(
    "%s is IMMUTABLE, not LEAKPROOF, not SECURITY DEFINER, pins search_path and is executable by the policy roles",
    async (name) => {
      const found = await owner().query(
        `SELECT provolatile, proleakproof, prosecdef, proparallel, proconfig FROM pg_proc
       WHERE pronamespace = 'app'::regnamespace AND proname = $1`,
        [name],
      );
      expect(found.rows).toEqual([
        {
          provolatile: "i",
          proleakproof: false,
          prosecdef: false,
          proparallel: "s",
          proconfig: ["search_path=pg_catalog, pg_temp"],
        },
      ]);
      const grants = await owner().query(`${GRANTEES} AND p.proname = $2`, ["app", name]);
      expect(grants.rows.map((row) => row.grantee).sort()).toEqual([...POLICY_ROLES].sort());
    },
  );

  it("apply_rls_template is executable by the owner alone", async () => {
    const found = await owner().query(`${GRANTEES} AND p.proname = 'apply_rls_template'`, ["app"]);
    expect(found.rows.map((row) => row.grantee)).toEqual(["shoutory_owner"]);
  });

  it.each(["shoutory_app", "shoutory_worker", "shoutory_auth", "shoutory_readonly"])(
    "%s cannot create objects in schema public",
    async (role) => {
      const found = await owner().query("SELECT has_schema_privilege($1, 'public', 'CREATE') AS can", [role]);
      expect(found.rows[0].can).toBe(false);
    },
  );

  it("no role or database setting carries an app.* value", async () => {
    const found = await owner().query(
      `SELECT s.setconfig FROM pg_db_role_setting s, unnest(s.setconfig) AS entry
       WHERE entry LIKE 'app.%'
         AND s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))`,
    );
    expect(found.rows).toEqual([]);
  });
});

// A function of schema app owned by the definer role that is not listed here fails the first test by name.
interface Definer {
  name: string;
  /** The identity arguments, so an added overload of the same name is caught. */
  args: string;
  callers: string[];
  helper?: true;
  /** A function that waits for row locks gives up after this long, set on the function itself. */
  lockTimeout?: string;
  /** A function that scans a day of the log gives up after this long, set on the function itself. */
  statementTimeout?: string;
  /** A function whose plan must follow its arguments, set on the function itself. */
  planCacheMode?: string;
}
const AUTH_APP_WORKER = ["shoutory_auth", "shoutory_app", "shoutory_worker"];
const SEALED_LINK =
  "link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer";
const APP_WORKER = ["shoutory_app", "shoutory_worker"];
const SEALED_FIELDS =
  "format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea";
const RESEAL_WRITE =
  "p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer";
const AI_SEALED =
  "p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea";
const DEFINERS: Definer[] = [
  { name: "bucket_take", args: "key text, scope text, cost integer", callers: AUTH_APP_WORKER },
  { name: "bucket_policy", args: "scope text", callers: ["shoutory_auth"] },
  {
    name: "api_log_write",
    args: "principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer, duration_ms integer, request_id text, idempotency_key_sha256 bytea, tool text",
    callers: ["shoutory_app"],
  },
  { name: "api_log_instance_read", args: "max_rows integer", callers: ["shoutory_app"] },
  { name: "api_rank", args: "ws uuid, who uuid", callers: [] },
  { name: "api_key_rank", args: "ws uuid, key uuid", callers: [] },
  { name: "api_key_tier", args: "ws uuid, key uuid", callers: [] },
  { name: "api_key_workspaces_of", args: "key uuid", callers: ["shoutory_app"] },
  { name: "acting_user", args: "actor uuid", callers: [] },
  { name: "api_keys_revoke_orphaned", args: "p_user uuid, p_ws uuid", callers: [] },
  { name: "api_keys_revoke_all", args: "p_user uuid, p_org uuid", callers: [] },
  { name: "oauth_grant_access", args: "grant_id uuid, ws uuid", callers: [], helper: true },
  { name: "oauth_grant_rank", args: "ws uuid, grant_id uuid", callers: [] },
  { name: "oauth_grant_tier", args: "ws uuid, grant_id uuid", callers: [] },
  { name: "oauth_tokens_end", args: "p_client text, p_user uuid", callers: [] },
  { name: "revoke_member_oauth_grants", args: "p_user uuid, p_ws uuid, p_org uuid", callers: [] },
  {
    name: "grant_workspace_consent",
    args: "p_client_id text, p_workspace_ids uuid[], p_scopes text[], p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "revoke_oauth_grant",
    args: "p_grant uuid, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "revoke_oauth_client_grants",
    args: "p_client_id text, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "oauth_access", args: "token_hash text, ws uuid", callers: ["shoutory_app"] },
  { name: "oauth_token_live", args: "token_hash text", callers: ["shoutory_app"] },
  { name: "oauth_grant_workspaces", args: "token_hash text", callers: ["shoutory_app"] },
  { name: "oauth_client_display", args: "p_client_id text", callers: ["shoutory_app"] },
  { name: "oauth_client_reach", args: "p_client_id text", callers: ["shoutory_app"] },
  { name: "oauth_app_reserve", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "oauth_app_claim",
    args: "p_ws uuid, p_client_id text, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "oauth_app_list", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "oauth_app_rename",
    args: "p_client_id text, p_name text, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "oauth_app_delete",
    args: "p_client_id text, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "connected_apps_list",
    args: "p_scope text, lim integer, after text",
    callers: ["shoutory_app"],
  },
  {
    name: "oauth_grant_scopes_set",
    args: "p_grant uuid, p_scopes text[], p_previous text[], p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "media_upload_link_read",
    args: "link_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "oauth_grant_used",
    args: "token_hash text, ws uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "post_activity",
    args: "p_ws uuid, p_post uuid, p_now timestamp with time zone",
    callers: ["shoutory_app"],
  },
  {
    name: "request_log_list",
    args: "p_ws uuid, p_principal uuid, p_status text, lim integer, before_at timestamp with time zone, before_id uuid",
    callers: ["shoutory_app"],
  },
  { name: "holds_developers_manage", args: "ws uuid", callers: ["shoutory_app", "shoutory_worker"] },
  { name: "user_access", args: "who uuid, ws uuid", callers: [], helper: true },
  { name: "api_key_access", args: "key uuid, ws uuid", callers: [], helper: true },
  { name: "api_key_scope_permissions", args: "scopes text[]", callers: [], helper: true },
  { name: "agent_gate", args: "p_ws uuid, p_kind text", callers: [] },
  { name: "agent_policy_hold", args: "p_ws uuid", callers: [] },
  { name: "agent_decider", args: "p_ws uuid, p_scope text", callers: [] },
  { name: "agent_channel_owners", args: "p_ws uuid, p_post uuid", callers: [], helper: true },
  {
    name: "agent_units_sync",
    args: "p_ws uuid, p_post uuid, p_over uuid[], p_drop uuid[], p_return boolean",
    callers: [],
  },
  { name: "agent_budget_ask", args: "p_ws uuid, p_post uuid, p_version uuid, p_sent uuid[]", callers: [] },
  { name: "agent_unit_late", args: "p_ws uuid, p_post uuid, p_variant uuid", callers: [] },
  { name: "agent_close_channels", args: "p_ws uuid, p_request uuid, p_revoked uuid[]", callers: [] },
  { name: "approval_draft", args: "p_ws uuid, p_post uuid, p_variants uuid[]", callers: [] },
  { name: "agent_close_open_requests", args: "p_ws uuid[], p_user uuid", callers: [] },
  { name: "marked_close_open_requests", args: "p_marked uuid[], p_user uuid", callers: [] },
  { name: "marked_stop_sources", args: "p_marked uuid[], p_user uuid", callers: [] },
  { name: "approval_variants_to_draft", args: "p_ws uuid, p_post uuid, p_variants uuid[]", callers: [] },
  { name: "approval_release_slot", args: "p_ws uuid, p_post uuid, p_variant uuid", callers: [] },
  { name: "approval_withdraw_variant", args: "p_ws uuid, p_post uuid, p_variant uuid", callers: [] },
  { name: "approval_request_to_draft", args: "p_ws uuid, p_request uuid", callers: [] },
  { name: "post_needs_approval", args: "p_ws uuid, p_post uuid", callers: [] },
  {
    name: "create_default_agent_policy",
    args: "p_ws uuid, p_key uuid, p_grant uuid, p_mode text",
    callers: [],
  },
  {
    name: "save_agent_policy",
    args: "p_ws uuid, p_policy uuid, p_mode text, p_cap integer, p_kinds text[], p_request_id text, p_ip bytea, p_expected integer",
    callers: ["shoutory_app"],
  },
  {
    name: "agent_budget_status",
    args: "p_ws uuid, p_now timestamp with time zone",
    callers: ["shoutory_app"],
  },
  {
    name: "agent_policy_list",
    args: "p_ws uuid, p_limit integer, p_after uuid, p_now timestamp with time zone",
    callers: ["shoutory_app"],
  },
  {
    name: "decide_budget_request",
    args: "p_ws uuid, p_request uuid, p_decision text, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "create_api_key",
    args: "organization_id uuid, name text, scopes text[], permissions text[], workspace_ids uuid[], expires_at timestamp with time zone, never_expires_reason text, public_id text, secret_hmac bytea, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "revoke_api_key", args: "key_id uuid, request_id text, ip_hmac bytea", callers: ["shoutory_app"] },
  {
    name: "reassign_api_key",
    args: "key_id uuid, new_creator uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "lookup_api_key",
    args: "public_id text, presented_hmac bytea, ws uuid",
    callers: ["shoutory_app"],
  },
  { name: "api_key_list", args: "workspace_id uuid, lim integer, after uuid", callers: ["shoutory_app"] },
  {
    name: "idem_begin",
    args: "workspace_id uuid, key text, request_hash bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "idem_finish",
    args: "workspace_id uuid, key text, request_hash bytea, holder uuid, response_status integer, response_body jsonb, response_headers jsonb",
    callers: ["shoutory_app"],
  },
  { name: "idem_release", args: "workspace_id uuid, key text, holder uuid", callers: ["shoutory_app"] },
  {
    name: "step_up_record",
    args: "session_id uuid, user_id uuid, method text",
    callers: ["shoutory_auth"],
  },
  { name: "sessions_end_user", args: "p_user uuid", callers: ["shoutory_worker"] },
  { name: "session_end", args: "p_session uuid", callers: ["shoutory_worker"] },
  {
    name: "step_up_read",
    args: "session_id uuid, user_id uuid",
    callers: ["shoutory_auth", "shoutory_app"],
  },
  {
    name: "password_recheck_set",
    args: "user_id uuid, due timestamp with time zone",
    callers: ["shoutory_auth"],
  },
  { name: "instance_admin_exists", args: "", callers: ["shoutory_app"] },
  {
    name: "admin_link_create",
    args: "p_digest text, p_email text, p_held_as text, p_request_id text",
    callers: ["shoutory_auth"],
  },
  { name: "admin_link_claim", args: "p_digest text", callers: ["shoutory_auth"] },
  { name: "admin_link_release", args: "p_digest text", callers: ["shoutory_auth"] },
  {
    name: "admin_link_spend",
    args: "p_digest text, p_user uuid, p_password_hash text, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_auth"],
  },
  { name: "agent_lock_policies", args: "p_user uuid", callers: [], helper: true },
  {
    name: "agent_ended_after",
    args: "p_policies uuid[], p_at timestamp with time zone",
    callers: [],
    helper: true,
  },
  {
    name: "audit_ended_grants",
    args: "p_ended jsonb, p_actor_kind text, p_actor_ref text, p_request_id text, p_ip_hmac bytea",
    callers: [],
    helper: true,
  },
  // The operator's command alone, under the role that also prints the admin link.
  { name: "second_factor_end", args: "p_email text, p_request_id text", callers: ["shoutory_auth"] },
  { name: "bucket_limits", args: "scope text", callers: [], helper: true },
  {
    name: "email_outbox_enqueue",
    args: `id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb, ${SEALED_LINK}, link_digest text, priority smallint, max_attempts smallint`,
    callers: ["shoutory_auth", "shoutory_app"],
  },
  { name: "sealed_key_ids", args: "", callers: ["shoutory_app", "shoutory_worker"] },
  { name: "settings_salt_ensure", args: "p_ws uuid, p_salt bytea", callers: ["shoutory_app"] },
  { name: "ai_admin_guard", args: "fname text, p_org uuid", callers: [], helper: true },
  { name: "ai_org_guard", args: "fname text, p_org uuid", callers: [], helper: true },
  { name: "ai_key_owner", args: "fname text, p_org uuid, p_ws uuid", callers: [], helper: true },
  {
    name: "ai_key_destroy",
    args: "p_key uuid",
    callers: [],
    helper: true,
  },
  {
    name: "ai_host_add",
    args: "p_org uuid, p_id uuid, p_scheme text, p_host text, p_port integer, p_base_path text, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "ai_host_remove",
    args: "p_org uuid, p_id uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  { name: "ai_org_view", args: "p_org uuid", callers: ["shoutory_app"] },
  { name: "ai_workspace_view", args: "p_ws uuid", callers: ["shoutory_app"] },
  { name: "ai_org_salt_ensure", args: "p_org uuid, p_salt bytea", callers: ["shoutory_app"] },
  {
    name: "ai_key_create",
    args: `p_org uuid, p_ws uuid, p_id uuid, p_provider_kind text, p_host_entry uuid, p_label text, p_last4 text, ${AI_SEALED}, p_request_id text, p_ip bytea`,
    callers: ["shoutory_app"],
  },
  {
    name: "ai_key_rotate",
    args: `p_org uuid, p_ws uuid, p_key uuid, p_generation integer, p_last4 text, ${AI_SEALED}, p_request_id text, p_ip bytea`,
    callers: ["shoutory_app"],
  },
  {
    name: "ai_key_revoke",
    args: "p_org uuid, p_ws uuid, p_key uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "ai_key_grant",
    args: "p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "ai_key_ungrant",
    args: "p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  { name: "ai_key_for_use", args: "p_ws uuid, p_provider_kind text, p_host_entry uuid", callers: APP_WORKER },
  {
    name: "ai_key_for_models",
    args: "p_ws uuid, p_provider_kind text, p_host_entry uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "ai_key_serving",
    args: "p_ws uuid, p_provider_kind text, p_host_entry uuid",
    callers: [],
    helper: true,
  },
  { name: "ai_settings_caller", args: "p_ws uuid", callers: [], helper: true },
  { name: "ai_settings_held", args: "p_ws uuid", callers: [], helper: true },
  { name: "ai_workspace_open", args: "p_ws uuid", callers: [], helper: true },
  { name: "ai_settings_view", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "ai_settings_save",
    args: "p_ws uuid, p_provider_kind text, p_host_entry uuid, p_model text, p_daily_cap bigint, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "ai_settings_switch",
    args: "p_ws uuid, p_enabled boolean, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  { name: "ai_call_key", args: "p_ws uuid, p_key uuid, p_generation integer", callers: [], helper: true },
  { name: "ai_call_own", args: "p_call uuid", callers: [], helper: true },
  { name: "ai_key_failing", args: "p_ws uuid, p_key uuid, p_generation integer", callers: ["shoutory_app"] },
  { name: "ai_choice", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "ai_call_start",
    args: "p_call uuid, p_ws uuid, p_key uuid, p_generation integer, p_provider_kind text, p_host_entry uuid, p_model text, p_purpose text, p_profile uuid, p_reserve bigint, p_request uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "ai_generation_claim",
    args: "p_ws uuid, p_request uuid, p_call uuid, p_purpose text, p_hash bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "ai_generation_settle",
    args: "p_ws uuid, p_request uuid, p_call uuid, p_output text, p_finish text",
    callers: ["shoutory_app"],
  },
  { name: "ai_generation_accept", args: "p_ws uuid, p_id uuid", callers: ["shoutory_app"] },
  {
    name: "ai_call_book",
    args: "p_call uuid, p_booked bigint, p_input integer, p_output integer, p_response_id text",
    callers: ["shoutory_app"],
  },
  { name: "ai_call_release", args: "p_call uuid, p_error_class text", callers: ["shoutory_app"] },
  { name: "ai_call_expire", args: "p_now timestamp with time zone", callers: ["shoutory_worker"] },
  { name: "ai_generation_facts", args: "p_ws uuid, p_texts text[], p_ids uuid[]", callers: ["shoutory_app"] },
  { name: "ai_key_sealed", args: "p_org uuid, p_ws uuid, p_key uuid", callers: ["shoutory_app"] },
  {
    name: "ai_credentials_reseal_batch",
    args: "lim integer, active_key_id text, after_id uuid",
    callers: ["shoutory_worker"],
  },
  { name: "ai_credentials_reseal_write", args: RESEAL_WRITE, callers: ["shoutory_worker"] },
  {
    name: "email_outbox_reseal_batch",
    args: "lim integer, active_key_id text, after_id uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "email_outbox_reseal_write",
    args: `id uuid, expected_generation integer, ${SEALED_LINK}`,
    callers: ["shoutory_worker"],
  },
  ...["channel_credentials", "instance_apps"].flatMap((table) => [
    {
      name: `${table}_reseal_batch`,
      args: "lim integer, active_key_id text, after_id uuid",
      callers: ["shoutory_worker"],
    },
    { name: `${table}_reseal_write`, args: RESEAL_WRITE, callers: ["shoutory_worker"] },
  ]),
  {
    name: "instance_setting_set",
    args: "key text, value jsonb, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "flags_read", args: "", callers: ["shoutory_app", "shoutory_worker"] },
  { name: "instance_admin_check", args: "", callers: ["shoutory_app"] },
  {
    name: "feature_flag_override_set",
    args: "flag_key text, enabled boolean, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "organization_owner_guard", args: "", callers: [] },
  {
    name: "audit_insert",
    args: "action text, resource_kind text, resource_id text, request_id text, ip_hmac bytea, metadata jsonb",
    callers: ["shoutory_app"],
  },
  {
    name: "audit_insert_instance",
    args: "action text, actor_kind text, actor_ref text, request_id text, ip_hmac bytea, metadata jsonb",
    callers: ["shoutory_auth"],
  },
  {
    name: "audit_append",
    args: "workspace_id uuid, organization_id uuid, actor_kind text, actor_ref text, action text, resource_kind text, resource_id text, request_id text, ip_hmac bytea, metadata jsonb",
    callers: [],
  },
  { name: "audit_immutable", args: "", callers: [], helper: true },
  { name: "resolve_workspace_access", args: "", callers: ["shoutory_app"] },
  { name: "resolve_workspace_access_one", args: "ws uuid", callers: ["shoutory_app"] },
  { name: "my_workspaces", args: "lim integer, after uuid", callers: ["shoutory_app"] },
  { name: "my_organizations", args: "lim integer, after uuid", callers: ["shoutory_app"] },
  {
    name: "workspace_create",
    args: "organization_id uuid, name text, requested_slug text, tz text, request_id text, ip_hmac bytea, bucket_key text, key uuid, template uuid, slug_fixed boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "organization_create",
    args: "name text, type text, request_id text, ip_hmac bytea, bucket_key text, key uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "workspace_archive",
    args: "workspace_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "workspace_unarchive",
    args: "workspace_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "workspace_avatar_set", args: "workspace_id uuid, media_id uuid", callers: ["shoutory_app"] },
  { name: "user_avatar_set", args: "at timestamp with time zone", callers: ["shoutory_app"] },
  { name: "workspace_guard", args: "", callers: [], helper: true },
  { name: "member_directory", args: "workspace_id uuid, lim integer, after uuid", callers: ["shoutory_app"] },
  { name: "role_weight", args: "key text", callers: [], helper: true },
  { name: "tenancy_rank", args: "ws uuid, who uuid", callers: [], helper: true },
  {
    name: "tenancy_enter",
    args: "fname text, ws uuid, caller uuid, need integer",
    callers: [],
    helper: true,
  },
  {
    name: "invitation_create",
    args: "workspace_id uuid, email text, role_key text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "invitation_revoke",
    args: "workspace_id uuid, invitation_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "my_invitations", args: "", callers: ["shoutory_app"] },
  {
    name: "invitation_accept_by_id",
    args: "p_invitation uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "organization_invitation_accept_by_id",
    args: "p_invitation uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "invitation_join",
    args: "p_invitation uuid, unconfirmed_ok boolean, request_id text, ip_hmac bytea",
    callers: [],
    helper: true,
  },
  {
    name: "organization_invitation_join",
    args: "p_invitation uuid, unconfirmed_ok boolean, request_id text, ip_hmac bytea",
    callers: [],
    helper: true,
  },
  { name: "portal_contact_disable", args: "p_ws uuid, p_contact uuid", callers: ["shoutory_app"] },
  { name: "portal_contact_enable", args: "p_ws uuid, p_contact uuid", callers: ["shoutory_app"] },
  { name: "portal_contact_needed_steps", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "portal_contact_set",
    args: "p_ws uuid, p_contact uuid, p_active boolean",
    callers: [],
    helper: true,
  },
  { name: "tenancy_lock", args: "ws uuid", callers: [], helper: true },
  { name: "admin_codes", args: "", callers: [] },
  { name: "permission_tier", args: "codes text[]", callers: [] },
  { name: "member_permissions", args: "ws uuid, who uuid", callers: [], helper: true },
  { name: "live_scopes", args: "scopes text[], ws uuid, who uuid", callers: [], helper: true },
  { name: "has_permission", args: "ws uuid, who uuid, code text", callers: [], helper: true },
  {
    name: "permission_enter",
    args: "fname text, ws uuid, caller uuid, need text",
    callers: [],
    helper: true,
  },
  { name: "permissions_valid", args: "codes text[]", callers: [] },
  { name: "role_by_key", args: "ws uuid, role_key text", callers: [], helper: true },
  {
    name: "organization_invitation_create",
    args: "organization_id uuid, email text, org_role text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "organization_invitation_reissue",
    args: "organization_id uuid, invitation_id uuid, token_digest bytea, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "organization_invitation_revoke",
    args: "organization_id uuid, invitation_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "organization_invitation_accept",
    args: "token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "organization_member_remove",
    args: "organization_id uuid, user_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "organization_member_list",
    args: "p_org uuid, p_limit integer, p_after uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "organization_invitation_list",
    args: "p_org uuid, p_limit integer, p_after uuid",
    callers: ["shoutory_app"],
  },
  { name: "approval_eligible", args: "perms text[]", callers: [], helper: true },
  { name: "role_named_in_approvals", args: "ws uuid, role_key text", callers: [] },
  { name: "roles_guard", args: "", callers: [] },
  { name: "role_workspace_guard", args: "", callers: [] },
  {
    name: "role_create",
    args: "workspace_id uuid, name text, permissions text[], request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "role_update",
    args: "workspace_id uuid, role_id uuid, name text, permissions text[], request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "role_archive",
    args: "workspace_id uuid, role_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "workspace_owner_guard", args: "", callers: [] },
  {
    name: "invitation_accept",
    args: "token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "member_role_set",
    args: "workspace_id uuid, user_id uuid, role_key text, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "member_needs_approval_set",
    args: "workspace_id uuid, user_id uuid, needs_approval boolean, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "member_remove",
    args: "workspace_id uuid, user_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "signup_gate", args: "email text", callers: ["shoutory_auth"] },
  { name: "signup_open", args: "", callers: ["shoutory_auth", "shoutory_app"] },
  { name: "instance_settings_read", args: "", callers: ["shoutory_app"] },
  {
    name: "instance_notice_set",
    args: "p_text text, p_ends_at timestamp with time zone, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "instance_notice_read", args: "", callers: ["shoutory_app"] },
  { name: "job_note_write", args: "p_key text, p_value jsonb", callers: ["shoutory_worker"] },
  { name: "job_note_read", args: "p_key text", callers: ["shoutory_worker"] },
  {
    name: "social_provider_set",
    args: "p_provider text, p_client_id text, p_secret jsonb, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "social_secret_generation", args: "p_provider text", callers: ["shoutory_app"] },
  { name: "social_providers_runtime", args: "", callers: ["shoutory_auth"] },
  {
    name: "instance_settings_reseal_batch",
    args: "lim integer, active_key_id text, after_id text",
    callers: ["shoutory_worker"],
  },
  {
    name: "instance_settings_reseal_write",
    args: RESEAL_WRITE.replace("p_id uuid", "p_id text"),
    callers: ["shoutory_worker"],
  },
  {
    name: "audit_chain_check",
    args: "day date, only_workspace uuid, scoped boolean",
    callers: ["shoutory_owner"],
  },
  { name: "audit_actor_labels", args: "p_ids uuid[]", callers: ["shoutory_app"] },
  { name: "audit_day_chains", args: "p_day date", callers: ["shoutory_owner"], statementTimeout: "10min" },
  { name: "audit_retention_get", args: "p_workspace uuid", callers: ["shoutory_app"] },
  {
    name: "audit_export_request",
    args: "p_workspace uuid, p_from date, p_to date, p_now timestamp with time zone, p_cap integer, p_lease_seconds integer, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "audit_export_claim",
    args: "p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "audit_export_page",
    args: "p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_after_at timestamp with time zone, p_after_id uuid, p_limit integer",
    callers: ["shoutory_worker"],
  },
  { name: "audit_export_keys_named", args: "p_keys text[]", callers: ["shoutory_worker"] },
  {
    name: "audit_export_end",
    args: "p_export uuid, p_workspace uuid, p_claimed text, p_ready boolean, p_reason text, p_rows integer, p_bytes bigint, p_expires_at timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "audit_exports_expired",
    args: "p_now timestamp with time zone, p_limit integer",
    callers: ["shoutory_worker"],
  },
  { name: "audit_export_remove", args: "p_export uuid, p_workspace uuid", callers: ["shoutory_worker"] },
  {
    name: "audit_retention_set",
    args: "p_workspace uuid, p_months integer, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "audit_retention_floor_get", args: "p_org uuid", callers: ["shoutory_app"] },
  {
    name: "audit_retention_floor_set",
    args: "p_org uuid, p_months integer, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "audit_org_log",
    args: "p_org uuid, p_limit integer, p_cursor uuid, p_now timestamp with time zone, p_actor text, p_action text, p_resource_kind text, p_resource_id text, p_from date, p_to date",
    callers: ["shoutory_app"],
    statementTimeout: "10s",
  },
  { name: "audit_longest_window", args: "", callers: ["shoutory_worker"] },
  {
    name: "audit_heads_gone",
    args: "p_days jsonb, p_now timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "audit_effective_retention",
    args: "p_workspace uuid",
    callers: ["shoutory_app", "shoutory_worker"],
  },
  {
    name: "audit_retention_cutoff",
    args: "p_workspace uuid, p_now timestamp with time zone",
    callers: ["shoutory_app", "shoutory_worker"],
  },
  {
    name: "audit_verify_day",
    args: "p_workspace uuid, p_day date",
    callers: ["shoutory_app"],
    statementTimeout: "10s",
  },
  {
    name: "audit_heads_unsigned",
    args: "p_cutoff date, p_limit integer, p_after_day date, p_after_workspace uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "audit_head_check",
    args: "p_workspace uuid, p_day date",
    callers: ["shoutory_worker"],
    statementTimeout: "10s",
  },
  {
    name: "audit_head_sign",
    args: "p_workspace uuid, p_day date, p_head bytea, p_signature bytea, p_alg text, p_key_id text",
    callers: ["shoutory_worker"],
  },
  {
    name: "copy_report",
    args: "p_copy text, p_role text, p_name text, p_version text, p_stopped boolean, p_minute timestamp with time zone, p_figures jsonb",
    callers: ["shoutory_app", "shoutory_worker"],
  },
  // What the operator's pages and the causes read. A worker works the causes out too, so it has what they need.
  { name: "copy_status", args: "", callers: APP_WORKER },
  { name: "publish_figures", args: "p_now timestamp with time zone", callers: ["shoutory_app"] },
  {
    name: "platform_figures",
    args: "p_now timestamp with time zone, p_days integer",
    callers: ["shoutory_app"],
  },
  { name: "stuck_figures", args: "p_now timestamp with time zone", callers: APP_WORKER },
  { name: "overdue_oldest", args: "p_now timestamp with time zone", callers: APP_WORKER },
  { name: "failing_networks", args: "p_now timestamp with time zone", callers: APP_WORKER },
  { name: "refresh_config_networks", args: "", callers: APP_WORKER },
  { name: "jobs_waiting", args: "p_leave_out text[]", callers: ["shoutory_app"] },
  { name: "work_figures", args: "p_now timestamp with time zone", callers: ["shoutory_app"] },
  { name: "request_figures", args: "p_now timestamp with time zone", callers: APP_WORKER },
  { name: "database_figures", args: "", callers: APP_WORKER },
  { name: "causes_claim", args: "p_now timestamp with time zone", callers: APP_WORKER },
  { name: "causes_store", args: "p_now timestamp with time zone, p_causes jsonb", callers: APP_WORKER },
  { name: "causes_read", args: "", callers: APP_WORKER },
  {
    name: "target_outcomes",
    args: "p_from timestamp with time zone, p_to timestamp with time zone, p_workspace uuid, p_provider text, p_variants uuid[]",
    callers: [],
    planCacheMode: "force_custom_plan",
  },
  { name: "stored_bytes", args: "p_workspace uuid", callers: [] },
  {
    name: "copy_dismiss",
    args: "p_copy text, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "restore_workspaces", args: "", callers: ["shoutory_worker"] },
  { name: "restore_hold", args: "p_ws uuid", callers: ["shoutory_worker"] },
  { name: "restore_feeds", args: "", callers: ["shoutory_worker"] },
  { name: "restore_confirm", args: "p_ws uuid", callers: ["shoutory_app"] },
  { name: "restore_went_out", args: "p_ws uuid, p_post uuid, p_variant uuid", callers: ["shoutory_app"] },
  { name: "restore_drop_unsent", args: "p_types text[]", callers: ["shoutory_worker"] },
  { name: "restore_revoke_access", args: "", callers: ["shoutory_worker"] },
  {
    name: "restore_digest",
    args: "p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  { name: "access_entry_read", args: "p_id uuid", callers: ["shoutory_worker"] },
  {
    name: "restore_access_known",
    args: "p_ids uuid[], p_since timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "restore_access",
    args: "p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_target text, p_user uuid, p_data jsonb",
    callers: ["shoutory_worker"],
  },
  {
    name: "restore_access_contact",
    args: "p_entry uuid, p_action text, p_ws uuid, p_target text",
    callers: ["shoutory_worker"],
  },
  {
    name: "restore_access_done",
    args: "p_entry uuid, p_kind text, p_resource text",
    callers: [],
    helper: true,
  },
  {
    name: "restore_access_record",
    args: "p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_resource text",
    callers: [],
    helper: true,
  },
  { name: "restore_access_leave", args: "p_ws uuid, p_user uuid", callers: [], helper: true },
  {
    name: "restore_access_member",
    args: "p_action text, p_ws uuid, p_target text, p_user uuid, p_data jsonb",
    callers: [],
    helper: true,
  },
  { name: "restore_access_org_leave", args: "p_org uuid, p_user uuid", callers: [], helper: true },
  {
    name: "restore_access_organization",
    args: "p_action text, p_org uuid, p_target text, p_user uuid, p_data jsonb",
    callers: [],
    helper: true,
  },
  {
    name: "restore_access_deletion",
    args: "p_action text, p_org uuid, p_ws uuid, p_data jsonb",
    callers: [],
    helper: true,
  },
  {
    name: "restore_access_key",
    args: "p_action text, p_ws uuid, p_target text, p_user uuid, p_data jsonb",
    callers: [],
    helper: true,
  },
  {
    name: "restore_access_app",
    args: "p_action text, p_target text, p_data jsonb",
    callers: [],
    helper: true,
  },
  {
    name: "restore_access_account",
    args: "p_action text, p_user uuid, p_data jsonb",
    callers: [],
    helper: true,
  },
  { name: "restore_access_handover", args: "p_user uuid", callers: [], helper: true },
  { name: "restore_access_suspend", args: "p_user uuid", callers: [], helper: true },
  {
    name: "restore_access_resource",
    args: "p_action text, p_ws uuid, p_target text, p_data jsonb",
    callers: [],
    helper: true,
  },
  { name: "restore_access_channel", args: "p_ws uuid, p_channel uuid", callers: [], helper: true },
  { name: "restore_access_webhook", args: "p_action text, p_ws uuid, p_id uuid", callers: [], helper: true },
  { name: "auth_way_changed", args: "", callers: [] },
  { name: "api_key_rehash", args: "p_public_id text, p_old bytea, p_new bytea", callers: ["shoutory_app"] },
  { name: "pepper_versions_held", args: "", callers: ["shoutory_worker"] },
  { name: "bot_claim_older", args: "p_ws uuid, p_digests bytea[]", callers: ["shoutory_app"] },
  { name: "restore_state_read", args: "", callers: ["shoutory_app", "shoutory_worker"] },
  { name: "restore_mark_raise", args: "", callers: ["shoutory_worker"] },
  { name: "restore_mark_stored", args: "", callers: ["shoutory_worker"] },
  { name: "restore_begin", args: "", callers: ["shoutory_worker"] },
  { name: "restore_finish", args: "p_mark bigint", callers: ["shoutory_worker"] },
  { name: "zone_recompute_candidates", args: "p_after uuid, p_limit integer", callers: ["shoutory_worker"] },
  {
    name: "zone_recompute_apply",
    args: "p_workspace uuid, p_variant uuid, p_expected_due_at timestamp with time zone, p_new_due_at timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  { name: "zone_rule_state_read", args: "", callers: ["shoutory_worker"] },
  { name: "zone_rule_state_write", args: "p_rule text", callers: ["shoutory_worker"] },
  {
    name: "queue_save",
    args: "workspace_id uuid, target_queue uuid, name text, tz text, expected_version integer, slots jsonb, channel_ids uuid[]",
    callers: ["shoutory_app"],
  },
  { name: "pause_queue", args: "workspace_id uuid, queue_id uuid", callers: ["shoutory_app"] },
  { name: "resume_queue", args: "workspace_id uuid, queue_id uuid", callers: ["shoutory_app"] },
  {
    name: "queue_delete",
    args: "workspace_id uuid, queue_id uuid, expected_version integer",
    callers: ["shoutory_app"],
    lockTimeout: "2s",
  },
  {
    name: "queue_slot_take",
    args: "p_ws uuid, p_queue uuid, p_post uuid, p_candidates timestamp with time zone[], p_after timestamp with time zone",
    callers: [],
    helper: true,
  },
  {
    name: "rss_item_schedule",
    args: "p_ws uuid, p_post uuid, p_version uuid, p_queue uuid, p_zone text, p_slot timestamp with time zone, p_creator uuid",
    callers: [],
  },
  {
    name: "rss_feed_queue_set",
    args: "workspace_id uuid, feed_id uuid, expected_version integer, queue_id uuid, daily_cap integer, add_signature boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "allocate_queue_slot",
    args: "workspace_id uuid, queue_id uuid, post_id uuid, mode text, candidates timestamp with time zone[], lead_seconds integer, expected_version uuid, variant_ids uuid[], local_due timestamp without time zone, due_tz text, due_disambiguation text, ask boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "release_queue_slot",
    args: "workspace_id uuid, post_id uuid, picked uuid[], keep_queue boolean",
    callers: [],
    helper: true,
  },
  {
    name: "reschedule_target",
    args: "p_ws uuid, p_variant uuid, p_args jsonb, p_absence_ok boolean",
    callers: [],
    helper: true,
  },
  {
    name: "recurrence_save",
    args: "workspace_id uuid, target_rule uuid, template_post uuid, name text, rule text, local_time text, tz text, starts_on date, expected_version integer, margin_seconds integer",
    callers: ["shoutory_app"],
  },
  {
    name: "recurrence_pause",
    args: "workspace_id uuid, rule_id uuid, margin_seconds integer",
    callers: ["shoutory_app"],
  },
  { name: "recurrence_resume", args: "workspace_id uuid, rule_id uuid", callers: ["shoutory_app"] },
  {
    name: "recurrence_delete",
    args: "workspace_id uuid, rule_id uuid, expected_version integer, margin_seconds integer",
    callers: ["shoutory_app"],
    lockTimeout: "2s",
  },
  {
    name: "recurrence_clear",
    args: "workspace_id uuid, rule_id uuid, margin_seconds integer",
    callers: [],
    helper: true,
  },
  { name: "recurrence_template_problem", args: "workspace_id uuid, post_id uuid", callers: [], helper: true },
  {
    name: "recurrence_plain",
    args: "workspace_id uuid, post_id uuid, cutoff timestamp with time zone",
    callers: ["shoutory_app"],
    helper: true,
  },
  {
    name: "label_save",
    args: "workspace_id uuid, target_label uuid, name text, colour text, expected_version integer",
    callers: ["shoutory_app"],
  },
  { name: "label_delete", args: "workspace_id uuid, label_id uuid", callers: ["shoutory_app"] },
  {
    name: "campaign_save",
    args: "workspace_id uuid, target_campaign uuid, name text, colour text, expected_version integer",
    callers: ["shoutory_app"],
  },
  { name: "campaign_archive", args: "workspace_id uuid, campaign_id uuid", callers: ["shoutory_app"] },
  {
    name: "post_labels_set",
    args: "workspace_id uuid, post_id uuid, label_ids uuid[], keep boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "post_campaign_set",
    args: "workspace_id uuid, post_id uuid, campaign_id uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "import_stage",
    args: "workspace_id uuid, file_name text, file_sha256 bytea, raw_rows jsonb",
    callers: ["shoutory_app"],
  },
  {
    name: "import_rows_set",
    args: "workspace_id uuid, job_id uuid, results jsonb",
    callers: ["shoutory_worker"],
  },
  { name: "commit_import", args: "workspace_id uuid, job_id uuid, rows jsonb", callers: ["shoutory_worker"] },
  { name: "import_cancel", args: "workspace_id uuid, job_id uuid", callers: ["shoutory_app"] },
  { name: "import_validate_request", args: "workspace_id uuid, job_id uuid", callers: ["shoutory_app"] },
  {
    name: "import_commit_request",
    args: "workspace_id uuid, job_id uuid, mode text",
    callers: ["shoutory_app"],
  },
  {
    name: "import_row_edit",
    args: "workspace_id uuid, job_id uuid, row_no integer, expected_version integer, patch jsonb",
    callers: ["shoutory_app"],
  },
  { name: "import_job_caller", args: "workspace_id uuid, purpose text", callers: [], helper: true },
  {
    name: "import_fetch_begin",
    args: "workspace_id uuid, job_id uuid, row_no integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "import_media_register",
    args: "workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, file_name text, mime text, declared_size bigint, workspace_max_bytes bigint",
    callers: ["shoutory_worker"],
  },
  {
    name: "import_media_mark",
    args: "workspace_id uuid, job_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text",
    callers: ["shoutory_worker"],
  },
  {
    name: "import_fetch_attach",
    args: "workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, live_id uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "import_fetch_finish",
    args: "workspace_id uuid, job_id uuid, row_no integer, reason text",
    callers: ["shoutory_worker"],
  },
  { name: "import_job_read", args: "workspace_id uuid, job_id uuid", callers: ["shoutory_worker"] },
  {
    name: "import_rows_read",
    args: "workspace_id uuid, job_id uuid, after_row integer, lim integer",
    callers: ["shoutory_worker"],
  },
  { name: "import_sweep", args: "", callers: ["shoutory_worker"] },
  {
    name: "rss_feed_save",
    args: "workspace_id uuid, url text, interval_minutes integer, channel_ids uuid[], add_signature boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "rss_feed_pause",
    args: "workspace_id uuid, feed_id uuid, expected_version integer",
    callers: ["shoutory_app"],
  },
  {
    name: "rss_feed_resume",
    args: "workspace_id uuid, feed_id uuid, expected_version integer",
    callers: ["shoutory_app"],
  },
  { name: "rss_feed_delete", args: "workspace_id uuid, feed_id uuid", callers: ["shoutory_app"] },
  { name: "rss_feeds_claim", args: "p_limit integer", callers: ["shoutory_worker"] },
  {
    name: "record_feed_items",
    args: "workspace_id uuid, feed_id uuid, claim_token uuid, result jsonb",
    callers: ["shoutory_worker"],
  },
  {
    name: "rss_feed_failed",
    args: "workspace_id uuid, feed_id uuid, claim_token uuid, reason text, next_fetch_at timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "evergreen_pool_save",
    args: "workspace_id uuid, target_pool uuid, queue_id uuid, min_gap_days integer, expected_version integer",
    callers: ["shoutory_app"],
  },
  {
    name: "save_approval_policy",
    args: "workspace_id uuid, expected_version integer, deletes_need_approval boolean, covered_origins text[], steps jsonb",
    callers: ["shoutory_app"],
  },
  {
    name: "deactivate_approval_policy",
    args: "workspace_id uuid, expected_version integer, confirm boolean",
    callers: ["shoutory_app"],
  },
  { name: "approval_covers", args: "p_ws uuid, p_post uuid", callers: APP_WORKER },
  { name: "approval_covered_posts", args: "p_ws uuid, p_posts uuid[]", callers: APP_WORKER },
  {
    name: "approval_fingerprint_for",
    args: "p_ws uuid, p_variant uuid, p_kind text, p_version uuid",
    callers: [],
  },
  { name: "evergreen_pool_delete", args: "workspace_id uuid, pool_id uuid", callers: ["shoutory_app"] },
  {
    name: "evergreen_item_add",
    args: "workspace_id uuid, pool_id uuid, post_id uuid",
    callers: ["shoutory_app"],
  },
  { name: "evergreen_item_remove", args: "workspace_id uuid, item_id uuid", callers: ["shoutory_app"] },
  {
    name: "evergreen_pools_page",
    args: "p_limit integer, p_held_seconds integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "evergreen_pool_preview",
    args: "p_workspace uuid, p_pool uuid, p_held_seconds integer",
    callers: ["shoutory_app"],
  },
  {
    name: "evergreen_pool_facts",
    args: "p_workspace uuid, p_pool uuid, p_limit integer, p_held_seconds integer",
    callers: [],
    helper: true,
  },
  {
    name: "evergreen_fill_apply",
    args: "p_workspace uuid, p_pool uuid, p_version integer, p_picks jsonb, p_status text",
    callers: ["shoutory_worker"],
  },
  {
    name: "snippet_save",
    args: "workspace_id uuid, target_snippet uuid, kind text, name text, body text, expected_version integer",
    callers: ["shoutory_app"],
  },
  { name: "snippet_delete", args: "workspace_id uuid, snippet_id uuid", callers: ["shoutory_app"] },
  {
    name: "hashtag_group_save",
    args: "workspace_id uuid, target_group uuid, name text, tags text[], expected_version integer",
    callers: ["shoutory_app"],
  },
  { name: "hashtag_group_delete", args: "workspace_id uuid, group_id uuid", callers: ["shoutory_app"] },
  {
    name: "template_save",
    args: "workspace_id uuid, target_template uuid, name text, snapshot jsonb, expected_version integer",
    callers: ["shoutory_app"],
  },
  { name: "template_delete", args: "workspace_id uuid, template_id uuid", callers: ["shoutory_app"] },
  {
    name: "idea_save",
    args: "workspace_id uuid, target_idea uuid, title text, body text, expected_version integer",
    callers: ["shoutory_app"],
  },
  { name: "idea_delete", args: "workspace_id uuid, idea_id uuid", callers: ["shoutory_app"] },
  { name: "idea_link", args: "workspace_id uuid, idea_id uuid, post_id uuid", callers: ["shoutory_app"] },
  {
    name: "mention_cache_put",
    args: "workspace_id uuid, channel_id uuid, entries jsonb",
    callers: ["shoutory_app"],
  },
  {
    name: "utm_preset_save",
    args: "workspace_id uuid, target_preset uuid, name text, source text, medium text, campaign text, content text, term text",
    callers: ["shoutory_app"],
  },
  { name: "utm_preset_delete", args: "workspace_id uuid, preset_id uuid", callers: ["shoutory_app"] },
  {
    name: "link_shortener_config_put",
    args: "workspace_id uuid, config_id uuid, endpoint text, url_field text, auth_header text, response_path text, generation integer, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea",
    callers: ["shoutory_app"],
  },
  { name: "link_shortener_config_delete", args: "workspace_id uuid", callers: ["shoutory_app"] },
  { name: "link_shortener_key_open", args: "workspace_id uuid", callers: ["shoutory_app"] },
  {
    name: "short_link_record",
    args: "workspace_id uuid, post_id uuid, variant_id uuid, links jsonb",
    callers: ["shoutory_app"],
  },
  {
    name: "link_shortener_configs_reseal_batch",
    args: "lim integer, active_key_id text, after_id uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "link_shortener_configs_reseal_write",
    args: "p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "notification_target_open",
    args: "workspace_id uuid, target_id uuid",
    callers: ["shoutory_app", "shoutory_worker"],
  },
  {
    name: "notification_target_save",
    args: "p_ws uuid, p_id uuid, p_kind text, p_name text, p_groups text[], p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea",
    callers: ["shoutory_app"],
  },
  { name: "notification_target_delete", args: "p_ws uuid, p_id uuid", callers: ["shoutory_app"] },
  { name: "webhook_caller", args: "p_ws uuid", callers: [] },
  { name: "webhook_salt_ensure", args: "p_ws uuid, p_salt bytea", callers: ["shoutory_app"] },
  {
    name: "webhook_delivery_claim",
    args: "p_now timestamp with time zone, p_limit integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "webhook_delivery_record",
    args: "p_ws uuid, p_id uuid, p_claim uuid, p_class text, p_status integer, p_excerpt text, p_duration_ms integer, p_now timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "webhook_fanout",
    args: "p_ws uuid, p_event uuid, p_type text, p_data jsonb, p_event_at timestamp with time zone, p_now timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  { name: "webhook_listened", args: "p_ws uuid[], p_types text[]", callers: ["shoutory_worker"] },
  {
    name: "webhook_redeliver",
    args: "p_ws uuid, p_endpoint uuid, p_delivery uuid, p_request_id text, p_ip bytea, p_now timestamp with time zone",
    callers: ["shoutory_app"],
  },
  { name: "webhook_endpoints_guard", args: "", callers: [] },
  {
    name: "webhook_endpoint_create",
    args: "p_ws uuid, p_id uuid, p_address text, p_events text[], p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "save_webhook_endpoint",
    args: "p_ws uuid, p_id uuid, p_expected integer, p_address text, p_events text[], p_disable boolean, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "rotate_webhook_secret",
    args: "p_ws uuid, p_id uuid, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "reenable_webhook_endpoint",
    args: "p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  { name: "post_events", args: "", callers: [] },
  { name: "queue_media_fits", args: "", callers: [] },
  { name: "media_fits_queue", args: "p_ws uuid, p_snapshot jsonb", callers: [] },
  { name: "copy_failed", args: "p_ws uuid, p_variant uuid, p_version uuid", callers: [], helper: true },
  { name: "sent_media", args: "element jsonb", callers: [], helper: true },
  { name: "outbox_operation_event", args: "", callers: [] },
  {
    name: "webhook_endpoint_tested",
    args: "p_ws uuid, p_id uuid, p_class text, p_status integer, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "webhook_endpoint_delete",
    args: "p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "webhook_endpoint_open",
    args: "workspace_id uuid, endpoint_id uuid",
    callers: ["shoutory_app", "shoutory_worker"],
  },
  ...["webhook_endpoints", "webhook_previous_secrets"].flatMap((table) => [
    {
      name: `${table}_reseal_batch`,
      args: "lim integer, active_key_id text, after_id uuid",
      callers: ["shoutory_worker"],
    },
    {
      name: `${table}_reseal_write`,
      args: "p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer",
      callers: ["shoutory_worker"],
    },
  ]),
  { name: "notification_delivery_claim", args: "p_limit integer", callers: ["shoutory_worker"] },
  {
    name: "notification_delivery_mark",
    args: "p_id uuid, p_attempt integer, p_outcome text, p_cause text, p_retry_after integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "notification_targets_reseal_batch",
    args: "lim integer, active_key_id text, after_id uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "notification_targets_reseal_write",
    args: "p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer",
    callers: ["shoutory_worker"],
  },
  ...["sso_providers", "sso_session_tokens"].flatMap((table) => [
    {
      name: `${table}_reseal_batch`,
      args: "lim integer, active_key_id text, after_id uuid",
      callers: ["shoutory_worker"],
    },
    {
      name: `${table}_reseal_write`,
      args: "p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer",
      callers: ["shoutory_worker"],
    },
  ]),
  { name: "sso_email_domain", args: "email text", callers: [], helper: true },
  { name: "sso_owner_guard", args: "fname text, org uuid", callers: [] },
  { name: "sso_break_glass_ok", args: "org uuid, skip uuid", callers: [] },
  {
    name: "organization_salt_ensure",
    args: "organization_id uuid, candidate bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "sso_provider_save",
    args: "organization_id uuid, issuer text, client_id text, groups_claim text, admin_mapping_enabled boolean, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, request_id text, ip_hmac bytea, provider_id uuid, seal_generation integer",
    callers: ["shoutory_app"],
  },
  {
    name: "sso_domain_add",
    args: "organization_id uuid, domain text, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "sso_domain_mark_verified",
    args: "organization_id uuid, domain_id uuid, request_id text, ip_hmac bytea, pepper_version text",
    callers: ["shoutory_app"],
  },
  {
    name: "sso_enforcement_set",
    args: "organization_id uuid, domain_id uuid, enforced boolean, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "sso_break_glass_set",
    args: "organization_id uuid, user_id uuid, on_flag boolean, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "sso_mapping_set",
    args: "organization_id uuid, idp_group text, role_key text, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "sso_session_hours_set",
    args: "organization_id uuid, hours integer, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "branding_org_guard", args: "fname text, org uuid", callers: [] },
  { name: "branding_resolved", args: "p_ws uuid", callers: [], helper: true },
  { name: "branding_view", args: "p_ws uuid", callers: [], helper: true },
  { name: "share_branding", args: "p_ws uuid, p_kind text", callers: ["shoutory_app"] },
  { name: "portal_branding_logo", args: "p_ws uuid", callers: ["shoutory_app"] },
  { name: "share_branding_logo", args: "p_ws uuid, p_kind text", callers: ["shoutory_app"] },
  { name: "organization_sender_open", args: "organization_id uuid", callers: ["shoutory_app"] },
  {
    name: "organization_sender_mark",
    args: "organization_id uuid, address text, verified boolean, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "mail_branding", args: "p_ws uuid", callers: ["shoutory_worker"] },
  { name: "mail_sender_refused", args: "p_ws uuid", callers: ["shoutory_worker"] },
  { name: "branding_logo_lock", args: "fname text, ws uuid, media uuid", callers: [], helper: true },
  {
    name: "organization_branding_save",
    args: "organization_id uuid, product_name text, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_workspace_id uuid, logo_media_id uuid, sender_address text, sender_name text, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "workspace_branding_save",
    args: "workspace_id uuid, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_media_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "sso_config", args: "organization_id uuid", callers: ["shoutory_app"] },
  { name: "sso_domain_open", args: "organization_id uuid, domain_id uuid", callers: ["shoutory_app"] },
  { name: "sso_enforced", args: "email text", callers: ["shoutory_auth"] },
  { name: "email_change_held", args: "email text", callers: ["shoutory_auth"] },
  {
    name: "email_change_confirm",
    args: "p_user uuid, p_digest text, p_keep_session uuid, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_auth"],
  },
  { name: "session_hold", args: "p_session uuid", callers: ["shoutory_app"] },
  {
    name: "account_handover",
    args: "p_user uuid, p_password_hash text, p_method text, p_request_id text, p_ip_hmac bytea",
    callers: [],
  },
  {
    name: "choose_password_confirm",
    args: "p_user uuid, p_digest text, p_password_hash text, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_auth"],
  },
  { name: "invitation_peek", args: "p_kind text, p_digest bytea", callers: ["shoutory_auth"] },
  { name: "sso_discover", args: "domain text", callers: ["shoutory_auth"] },
  { name: "sso_provider_for_domain", args: "domain text", callers: ["shoutory_auth"] },
  { name: "sso_provider_open", args: "provider_id uuid", callers: ["shoutory_auth"] },
  {
    name: "sso_identity_decide",
    args: "provider_id uuid, sub text, email text, request_id text, ip_hmac bytea",
    callers: ["shoutory_auth"],
  },
  { name: "sso_identity_bind", args: "provider_id uuid, user_id uuid, sub text", callers: ["shoutory_auth"] },
  {
    name: "sso_membership_apply",
    args: "provider_id uuid, user_id uuid, groups text[]",
    callers: ["shoutory_auth"],
  },
  {
    name: "sso_session_register",
    args: "session_id uuid, provider_id uuid, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea",
    callers: ["shoutory_auth"],
  },
  { name: "sso_session_cap", args: "session_id uuid", callers: ["shoutory_auth"] },
  {
    name: "sso_break_glass_used",
    args: "email text, request_id text, ip_hmac bytea",
    callers: ["shoutory_auth"],
  },
  { name: "sso_last_break_glass", args: "user_id uuid", callers: ["shoutory_auth"] },
  { name: "sso_domain_reverify_due", args: "lim integer, older interval", callers: ["shoutory_worker"] },
  {
    name: "sso_domain_reverify_ok",
    args: "organization_id uuid, domain text, pepper_version text",
    callers: ["shoutory_worker"],
  },
  {
    name: "sso_domain_reverify_fail",
    args: "organization_id uuid, domain text, request_id text",
    callers: ["shoutory_worker"],
  },
  { name: "sso_sweep_claim", args: "lim integer, lease interval", callers: ["shoutory_worker"] },
  {
    name: "sso_sweep_settle",
    args: "session_id uuid, expected_version bigint, outcome text, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, secret_format_version integer",
    callers: ["shoutory_worker"],
  },
  { name: "sso_sweep_ended", args: "lim integer", callers: ["shoutory_worker"] },
  {
    name: "calendar_events_after",
    args: "workspace_id uuid, after_xid xid8, after_id uuid, lim integer",
    callers: ["shoutory_app"],
  },
  {
    name: "calendar_events_since",
    args: "after_xid xid8, after_id uuid, lim integer",
    callers: ["shoutory_app"],
  },
  {
    name: "calendar_state",
    args: "p_ws uuid, p_variant uuid, p_schedule_state text",
    callers: APP_WORKER,
    helper: true,
  },
  { name: "outbox_notify", args: "", callers: [], helper: true },
  {
    name: "recurrence_rules_page",
    args: "p_after uuid, p_limit integer, p_now timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "recurrence_expand_apply",
    args: "p_workspace uuid, p_rule uuid, p_version integer, p_cursor timestamp without time zone, p_next_cursor timestamp without time zone, p_margin_seconds integer, p_occurrences jsonb, p_rule_invalid boolean, p_next_due timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "email_suppression_add",
    args: "email_digest text, reason text",
    callers: ["shoutory_worker", "shoutory_app"],
  },
  { name: "email_outbox_claim", args: "lim integer", callers: ["shoutory_worker"] },
  { name: "email_outbox_mark", args: "id uuid, attempt integer, ok boolean", callers: ["shoutory_worker"] },
  {
    name: "outbox_claim",
    args: "lim integer, only_types text[], skip_types text[]",
    callers: ["shoutory_worker"],
  },
  {
    name: "outbox_fail",
    args: "id uuid, created_at text, attempt integer, final boolean",
    callers: ["shoutory_worker"],
  },
  {
    name: "outbox_heartbeat",
    args: "id uuid, created_at text, attempt integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "outbox_mark",
    args: "id uuid, created_at text, attempt integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "outbox_mark_set",
    args: "ids uuid[], created_ats text[], attempts integer[]",
    callers: ["shoutory_worker"],
  },
  {
    name: "outbox_release",
    args: "id uuid, created_at text, attempt integer",
    callers: ["shoutory_worker"],
  },
  { name: "ensure_partitions", args: "", callers: ["shoutory_worker"] },
  { name: "purge_expired", args: "class text", callers: ["shoutory_worker"] },
  { name: "outbox_lag", args: "", callers: APP_WORKER },
  { name: "worker_status", args: "", callers: APP_WORKER },
  { name: "job_lag", args: "p_leave_out text[]", callers: APP_WORKER },
  {
    name: "channel_disable",
    args: "workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "channel_enable",
    args: "workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "channel_disconnect",
    args: "workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "channel_defaults_set",
    args: "workspace_id uuid, channel_id uuid, signature_id uuid, utm_preset_id uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "channel_rename",
    args: "workspace_id uuid, channel_id uuid, nickname text",
    callers: ["shoutory_app"],
  },
  { name: "credential_destroy", args: "workspace_id uuid, channel_id uuid", callers: APP_WORKER },
  {
    name: "post_schedule",
    args: "workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, ask boolean, confirm_hold_release boolean",
    callers: ["shoutory_app"],
  },
  { name: "post_release", args: "workspace_id uuid, post_id uuid", callers: ["shoutory_app"] },
  {
    name: "post_schedule_apply",
    args: "workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, confirm_hold_release boolean",
    callers: [],
  },
  {
    name: "decide_approval_step",
    args: "p_ws uuid, p_request uuid, p_decision text, p_comment text, p_providers jsonb, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "approval_bulk_decide",
    args: "p_ws uuid, p_requests uuid[], p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "withdraw_approval_request",
    args: "p_ws uuid, p_request uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "approval_inbox",
    args: "p_ws uuid, p_after jsonb, p_limit integer",
    callers: ["shoutory_app"],
  },
  { name: "approval_request_view", args: "p_ws uuid, p_request uuid", callers: ["shoutory_app"] },
  { name: "approval_reviewers", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "approval_is_stale",
    args: "p_ws uuid, p_kind text, p_version uuid, p_fingerprints jsonb",
    callers: [],
  },
  {
    name: "approval_manifest_recheck",
    args: "p_digests jsonb, p_limit integer",
    callers: ["shoutory_worker"],
  },
  { name: "approval_may_decide", args: "p_ws uuid, p_request uuid, p_caller uuid", callers: [] },
  { name: "approval_open_all", args: "p_after jsonb, p_limit integer", callers: ["shoutory_app"] },
  { name: "approval_decidable_count", args: "p_ws uuid", callers: ["shoutory_app"] },
  { name: "channels_expiring_unrefreshable", args: "", callers: ["shoutory_app"] },
  {
    name: "workspace_channels_expiring",
    args: "p_ws uuid, p_now timestamp with time zone, p_days integer",
    callers: ["shoutory_app"],
  },
  {
    name: "brand_kit_save",
    args: "p_ws uuid, p_words text[], p_expected integer",
    callers: ["shoutory_app"],
  },
  {
    name: "workspace_notes_save",
    args: "p_ws uuid, p_text text, p_expected integer",
    callers: ["shoutory_app"],
  },
  {
    name: "channel_quota_used",
    args: "p_ws uuid, p_channel uuid, p_quota_key text, p_window_seconds integer",
    callers: ["shoutory_app"],
  },
  { name: "approval_deactivate_apply", args: "p_ws uuid", callers: [] },
  { name: "approval_off_plan", args: "p_ws uuid", callers: [] },
  { name: "approval_ask_view", args: "p_ws uuid, p_post uuid", callers: ["shoutory_app"] },
  {
    name: "post_approval_cancel",
    args: "p_ws uuid, p_post uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  { name: "approval_recheck_deciders", args: "p_ws uuid", callers: [] },
  { name: "approval_finalize", args: "p_ws uuid, p_request uuid, p_providers jsonb", callers: [] },
  { name: "approval_finalize_publish", args: "p_ws uuid, p_request uuid", callers: [] },
  { name: "post_edit_apply_variant", args: "p_ws uuid, p_variant uuid, p_element jsonb", callers: [] },
  {
    name: "post_edit_unsent",
    args: "p_ws uuid, p_variant uuid, p_element jsonb, p_takes jsonb",
    callers: [],
    helper: true,
  },
  {
    name: "undo_approval_decision",
    args: "p_ws uuid, p_request uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "comment_create",
    args: "p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_visibility text, p_body text, p_suggestion jsonb",
    callers: ["shoutory_app"],
  },
  { name: "comment_edit", args: "p_ws uuid, p_comment uuid, p_body text", callers: ["shoutory_app"] },
  {
    name: "comment_delete",
    args: "p_ws uuid, p_comment uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "comment_set_visibility",
    args: "p_ws uuid, p_comment uuid, p_visibility text, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "comment_resolve",
    args: "p_ws uuid, p_comment uuid, p_resolved boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "apply_suggestion",
    args: "p_ws uuid, p_comment uuid, p_expected uuid, p_snapshot jsonb, p_hash bytea",
    callers: ["shoutory_app"],
  },
  { name: "post_variant_revoke_grants", args: "", callers: [] },
  { name: "approval_lock_grants", args: "p_ws uuid, p_post uuid", callers: [] },
  {
    name: "approval_resubmit",
    args: "p_ws uuid, p_post uuid, p_locked uuid[], p_moved uuid[], p_reason text",
    callers: [],
  },
  {
    name: "resolve_operation_core",
    args: "p_ws uuid, p_op uuid, p_kind text, p_args jsonb, p_again boolean",
    callers: [],
    planCacheMode: "force_custom_plan",
  },
  { name: "approval_step_candidates", args: "p_ws uuid, p_step jsonb", callers: [] },
  {
    name: "approval_barred",
    args: "p_ws uuid, p_post uuid, p_second uuid, p_agent boolean, p_asker boolean",
    callers: [],
  },
  {
    name: "approval_no_eligible",
    args: "p_ws uuid, p_plan jsonb, p_post uuid, p_second uuid, p_request uuid",
    callers: [],
  },
  { name: "approval_lock_open", args: "p_ws uuid, p_post uuid", callers: [] },
  { name: "approval_lock_held", args: "p_ws uuid, p_post uuid", callers: [] },
  { name: "approval_unschedule_hold", args: "p_ws uuid, p_locked uuid[], p_stopped uuid[]", callers: [] },
  { name: "approval_lock_policy", args: "p_ws uuid", callers: [] },
  { name: "approval_scope_rows", args: "p_ws uuid, p_post uuid, p_version uuid, p_step jsonb", callers: [] },
  {
    name: "issue_portal_grant",
    args: "p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone, p_handed boolean",
    callers: ["shoutory_app"],
  },
  { name: "portal_maker_ok", args: "p_ws uuid, p_user uuid", callers: ["shoutory_app"] },
  {
    name: "portal_handed_links_set",
    args: "p_ws uuid, p_enabled boolean, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "revoke_portal_grant", args: "p_ws uuid, p_grant uuid", callers: ["shoutory_app"] },
  { name: "portal_context", args: "p_device bytea", callers: ["shoutory_app"] },
  {
    name: "portal_swap_grant",
    args: "p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone, p_by uuid, p_replace uuid, p_handed boolean",
    callers: [],
  },
  {
    name: "portal_open",
    args: "p_token bytea, p_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "portal_request_new_link",
    args: "p_token bytea, p_new_hash bytea, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "add_portal_contact",
    args: "p_ws uuid, p_email text, p_name text, p_locale text",
    callers: ["shoutory_app"],
  },
  { name: "portal_lock_grant", args: "p_ws uuid", callers: [] },
  {
    name: "share_open",
    args: "p_token bytea, p_kind text, p_new_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean",
    callers: ["shoutory_app"],
  },
  { name: "share_context", args: "p_device bytea", callers: ["shoutory_app"] },
  { name: "share_lock_link", args: "p_ws uuid, p_kind text", callers: [] },
  {
    name: "share_calendar_range",
    args: "p_ws uuid, p_from timestamp with time zone, p_to timestamp with time zone",
    callers: ["shoutory_app"],
  },
  { name: "share_preview", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "share_preview_comment",
    args: "p_ws uuid, p_body text, p_name text, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  { name: "share_media", args: "p_ws uuid, p_media uuid, p_profile text", callers: ["shoutory_app"] },
  {
    name: "create_share_link",
    args: "p_ws uuid, p_kind text, p_post uuid, p_expires timestamp with time zone, p_token_hash bytea, p_provider text, p_host text, p_expected text",
    callers: ["shoutory_app"],
  },
  { name: "revoke_share_link", args: "p_ws uuid, p_link uuid", callers: ["shoutory_app"] },
  { name: "connect_link_facts", args: "p_ws uuid", callers: ["shoutory_app"] },
  { name: "connect_link_salt", args: "p_ws uuid, p_salt bytea", callers: ["shoutory_app"] },
  {
    name: "connect_link_begin",
    args: "p_ws uuid, p_flow uuid, p_device bytea, p_state bytea, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_uri text",
    callers: ["shoutory_app"],
  },
  {
    name: "connect_link_take",
    args: "p_ws uuid, p_device bytea, p_state bytea, p_provider text, p_host text, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "connect_link_channel",
    args: "p_ws uuid, p_provider text, p_account_kind text, p_provider_account_id text, p_instance_host text, p_display_name text, p_handle text, p_avatar text, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "connect_link_store",
    args: "p_ws uuid, p_channel uuid, p_expected_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_access_expires_at timestamp with time zone, p_refresh_expires_at timestamp with time zone, p_refresh_digest text, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "confirm_linked_channel",
    args: "p_ws uuid, p_channel uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "portal_review_list",
    args: "p_ws uuid, p_decided boolean, p_after jsonb, p_unsent boolean",
    callers: ["shoutory_app"],
  },
  { name: "portal_send_answer", args: "p_ws uuid, p_variant uuid", callers: [], helper: true },
  { name: "portal_review_view", args: "p_ws uuid, p_request uuid", callers: ["shoutory_app"] },
  { name: "portal_shell", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "portal_comments",
    args: "p_ws uuid, p_post uuid, p_version uuid, p_after uuid, p_limit integer",
    callers: ["shoutory_app"],
  },
  {
    name: "portal_has_open_comment",
    args: "p_ws uuid, p_post uuid, p_version uuid",
    callers: ["shoutory_app"],
  },
  { name: "portal_media", args: "p_ws uuid, p_media uuid, p_profile text", callers: ["shoutory_app"] },
  {
    name: "portal_hold",
    args: "p_ws uuid, p_request uuid, p_note text, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "portal_undo",
    args: "p_ws uuid, p_request uuid, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "approval_undo",
    args: "p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid",
    callers: [],
  },
  { name: "approval_undo_until", args: "p_decided timestamp with time zone", callers: [], helper: true },
  {
    name: "portal_comment",
    args: "p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_body text, p_request_id text, p_ip bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "portal_decide",
    args: "p_ws uuid, p_request uuid, p_decision text, p_note text, p_providers jsonb, p_request_id text, p_ip bytea, p_ip_raw inet, p_claimed_name text, p_claimed_email text",
    callers: ["shoutory_app"],
  },
  {
    name: "approval_decide",
    args: "p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid, p_claimed_name text, p_claimed_email text, p_decision text, p_note text, p_providers jsonb",
    callers: [],
  },
  {
    name: "approval_supersede",
    args: "p_ws uuid, p_post uuid, p_locked uuid[], p_reason text, p_kind text",
    callers: [],
  },
  { name: "approval_edit_supersede", args: "p_ws uuid, p_post uuid, p_locked uuid[]", callers: [] },
  { name: "approval_require_locked", args: "p_ws uuid, p_post uuid, p_locked uuid[]", callers: [] },
  {
    name: "approval_revoke_live",
    args: "p_ws uuid, p_variants uuid[], p_kind text, p_reason text",
    callers: [],
  },
  {
    name: "approval_submit",
    args: "p_ws uuid, p_post uuid, p_version uuid, p_kind text, p_variants uuid[], p_requested_by uuid",
    callers: [],
  },
  {
    name: "post_publish_now",
    args: "workspace_id uuid, post_id uuid, chosen_variants uuid[], expected_version uuid, ask boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "post_unschedule",
    args: "workspace_id uuid, post_id uuid, variant_ids uuid[]",
    callers: ["shoutory_app"],
  },
  {
    name: "post_reschedule",
    args: "p_ws uuid, p_variant uuid, p_args jsonb",
    callers: ["shoutory_app"],
  },
  { name: "approval_lock_open_all", args: "p_ws uuid, p_posts uuid[]", callers: [] },
  { name: "post_bulk_discard", args: "p_ws uuid, p_post uuid", callers: ["shoutory_app"] },
  {
    name: "post_require_cancel",
    args: "p_ws uuid, p_post uuid, p_variants uuid[]",
    callers: [],
    helper: true,
  },
  { name: "post_cancel_sends", args: "p_ws uuid, p_variants uuid[]", callers: [], helper: true },
  {
    name: "post_send_waiting",
    args: "p_ws uuid, p_variant uuid, p_states text[]",
    callers: [],
    helper: true,
  },
  { name: "post_freeze_latest", args: "p_ws uuid, p_variant uuid", callers: [], helper: true },
  { name: "named_offset", args: "p_at timestamp with time zone, p_zone text", callers: [], helper: true },
  { name: "local_at", args: "p_at timestamp with time zone, p_zone text", callers: [], helper: true },
  { name: "post_variant_local_time", args: "", callers: [] },
  {
    name: "approval_ask_for_move",
    args: "p_ws uuid, p_post uuid, p_moved uuid[]",
    callers: [],
    helper: true,
  },
  { name: "post_move_holds", args: "p_ws uuid, p_post uuid", callers: [], helper: true },
  { name: "post_undiscard", args: "p_ws uuid, p_post uuid", callers: ["shoutory_app"] },
  {
    name: "post_shift",
    args: "p_ws uuid, p_post uuid, p_first timestamp with time zone, p_targets jsonb, p_confirm boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "queue_arrange",
    args: "p_ws uuid, p_queue uuid, p_version integer, p_moves jsonb, p_confirm boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "post_changed_targets",
    args: "workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb",
    callers: ["shoutory_app"],
  },
  {
    name: "post_edit",
    args: "workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, providers jsonb, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "post_delete",
    args: "workspace_id uuid, post_id uuid, expected_version uuid, variant_ids uuid[], providers jsonb, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "post_discard",
    args: "workspace_id uuid, post_id uuid, expected_version uuid",
    callers: ["shoutory_app"],
  },
  { name: "credential_open_revoking", args: "workspace_id uuid, channel_id uuid", callers: APP_WORKER },
  {
    name: "credential_revoke_claim",
    args: "p_workspace uuid, p_channel uuid, p_seen text",
    callers: ["shoutory_worker"],
  },
  { name: "credentials_revoking_stale", args: "p_age interval", callers: ["shoutory_worker"] },
  {
    name: "notice_create",
    args: "workspace_id uuid, user_id uuid, kind text, subject_id uuid, level text, vars jsonb",
    callers: ["shoutory_worker"],
  },
  {
    name: "notice_recipients",
    args: "workspace_id uuid, kind text, subject_id uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "notification_fan_out",
    args: "p_type text, p_outbox_id uuid, p_ws uuid, p_payload jsonb",
    callers: ["shoutory_worker"],
  },
  { name: "notification_mark_read", args: "p_ws uuid, p_id uuid", callers: ["shoutory_app"] },
  {
    name: "notification_mark_all_read",
    args: "p_ws uuid, p_up_to timestamp with time zone, p_snapshot pg_snapshot",
    callers: ["shoutory_app"],
  },
  { name: "notification_preferences_read", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "notification_preference_set",
    args: "p_ws uuid, p_group text, p_channel text, p_enabled boolean",
    callers: ["shoutory_app"],
  },
  {
    name: "digest_due",
    args: "p_now timestamp with time zone, p_limit integer, p_after_due timestamp with time zone, p_after_member uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "digest_claim",
    args: "p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  { name: "digest_state", args: "p_ws uuid", callers: ["shoutory_app"] },
  {
    name: "notification_digest_schedule_set",
    args: "p_ws uuid, p_frequency text, p_local_time time without time zone, p_tz text",
    callers: ["shoutory_app"],
  },
  {
    name: "notification_events_after",
    args: "p_ws uuid, after_xid xid8, after_id uuid, lim integer",
    callers: ["shoutory_app"],
  },
  {
    name: "notification_events_since",
    args: "after_xid xid8, after_id uuid, lim integer",
    callers: ["shoutory_app"],
  },
  { name: "notifications_notify", args: "", callers: [], helper: true },
  { name: "user_locale_set", args: "p_user_id uuid, p_locale text", callers: ["shoutory_auth"] },
  { name: "user_locale_of", args: "p_user_id uuid", callers: ["shoutory_auth"] },
  { name: "user_locale_choose", args: "p_locale text", callers: ["shoutory_app"] },
  { name: "chosen_locale_of", args: "", callers: ["shoutory_app"] },
  { name: "chosen_locale_by_email", args: "p_email text", callers: ["shoutory_app", "shoutory_auth"] },
  { name: "account_joined_by_link", args: "p_user_id uuid", callers: ["shoutory_auth"] },
  { name: "notice_candidates", args: "p_kind text, p_limit integer", callers: ["shoutory_worker"] },
  { name: "notice_people", args: "workspace_id uuid, kind text, subject_id uuid", callers: [] },
  {
    name: "notice_published_done",
    args: "p_workspace_id uuid, p_post_id uuid, p_level text",
    callers: ["shoutory_worker"],
  },
  {
    name: "notice_escalation_advance",
    args: "p_workspace_id uuid, p_operation_id uuid, p_step integer",
    callers: ["shoutory_worker"],
  },
  { name: "credential_caller", args: "workspace_id uuid, need text", callers: [], helper: true },
  { name: "workspace_salt_ensure", args: "workspace_id uuid, salt bytea", callers: APP_WORKER },
  {
    name: "channel_connect",
    args: "workspace_id uuid, provider_id text, account_kind text, provider_account_id text, instance_host text, display_name text, handle text, avatar text, reconnect_channel_id uuid, request_id text, ip_hmac bytea, taken_challenge_id uuid",
    callers: APP_WORKER,
  },
  {
    name: "credential_put",
    args: `workspace_id uuid, channel_id uuid, expected_generation integer, ${SEALED_FIELDS}, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb, request_id text, ip_hmac bytea, secret_kind text, taken_challenge_id uuid`,
    callers: APP_WORKER,
  },
  { name: "credential_open", args: "workspace_id uuid, channel_id uuid", callers: APP_WORKER },
  {
    name: "credential_refresh_begin",
    args: "workspace_id uuid, channel_id uuid, lease_owner text, lease_seconds integer",
    callers: APP_WORKER,
  },
  {
    name: "credential_refresh_commit",
    args: `workspace_id uuid, channel_id uuid, expected_digest text, expected_generation integer, expected_fencing integer, ${SEALED_FIELDS}, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text`,
    callers: APP_WORKER,
  },
  {
    name: "credential_refresh_fail",
    args: "workspace_id uuid, channel_id uuid, expected_digest text, expected_fencing integer, outcome text, state_reason text, operator_fault boolean",
    callers: APP_WORKER,
  },
  { name: "due_token_refreshes", args: "lim integer, margin_seconds integer", callers: ["shoutory_worker"] },
  { name: "channels_expire_tokens", args: "lim integer", callers: ["shoutory_worker"] },
  {
    name: "channel_revoke_confirmed",
    args: "workspace_id uuid, channel_id uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "channel_check_begin",
    args: "workspace_id uuid, channel_id uuid",
    callers: ["shoutory_app", "shoutory_worker"],
  },
  {
    name: "channel_health_record",
    args: "workspace_id uuid, channel_id uuid, health text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb, refused boolean",
    callers: APP_WORKER,
  },
  {
    name: "channel_checks_due",
    args: "p_limit integer, p_daily text[]",
    callers: ["shoutory_worker"],
  },
  { name: "channel_picture_read", args: "p_ws uuid, p_channel uuid", callers: APP_WORKER },
  { name: "channel_picture_set", args: "p_ws uuid, p_channel uuid, p_key text", callers: APP_WORKER },
  { name: "share_preview_picture", args: "p_ws uuid, p_channel uuid", callers: ["shoutory_app"] },
  {
    name: "portal_review_picture",
    args: "p_ws uuid, p_request uuid, p_channel uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "oauth_flow_put",
    args: `flow_id uuid, workspace_id uuid, provider_id text, state_hash bytea, channel_id uuid, instance_host text, ${SEALED_FIELDS}, request_uri text`,
    callers: ["shoutory_app"],
  },
  {
    name: "oauth_flow_take",
    args: "state_digest bytea, want_provider text, want_host text, request_id text, ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "oauth_flow_connected",
    args: "p_flow uuid, p_channel uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "instance_app_put",
    args: `p_id uuid, p_ws uuid, p_provider text, p_host text, p_scopes text, p_client_id text, ${SEALED_FIELDS}, p_replaces text`,
    callers: ["shoutory_app"],
  },
  {
    name: "instance_app_get",
    args: "p_ws uuid, p_provider text, p_host text, p_scopes text",
    callers: APP_WORKER,
  },
  {
    name: "connect_challenge_take",
    args: "workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea",
    callers: APP_WORKER,
  },
  {
    name: "provider_app_ensure",
    args: "p_workspace_id uuid, p_id uuid, p_provider text, p_client_id text, p_redirect_uri text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea",
    callers: APP_WORKER,
  },
  {
    name: "provider_apps_reseal_batch",
    args: "lim integer, active_key_id text, after_id uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "provider_apps_reseal_write",
    args: "p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer",
    callers: ["shoutory_worker"],
  },
  { name: "bot_claim", args: "p_bot_digest bytea, p_workspace_id uuid", callers: [] },
  { name: "bot_claim_live", args: "p_bot_digest bytea", callers: [], helper: true },
  { name: "bot_claim_release", args: "", callers: [] },
  {
    name: "connect_challenge_put",
    args: `challenge_id uuid, workspace_id uuid, provider_id text, code_hash bytea, bot_digest bytea, channel_id uuid, ${SEALED_FIELDS}`,
    callers: ["shoutory_app"],
  },
  {
    name: "connect_challenge_renew",
    args: "workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "connect_challenge_status",
    args: "workspace_id uuid, provider_id text, challenge_id uuid",
    callers: ["shoutory_app"],
  },
  { name: "connect_challenge_open_due", args: "p_limit integer", callers: ["shoutory_worker"] },
  {
    name: "connect_challenge_match",
    args: "p_bot_digest bytea, p_code_hash bytea, p_chat_id text, p_chat_title text, p_next_offset bigint",
    callers: ["shoutory_worker"],
  },
  {
    name: "connect_challenge_hold",
    args: "p_workspace_id uuid, p_provider_id text, p_bot_digest bytea, p_code_hash bytea, p_reason text",
    callers: ["shoutory_worker"],
  },
  {
    name: "media_caller",
    args: "workspace_id uuid, min_rank integer, job_ok boolean",
    callers: [],
    helper: true,
  },
  { name: "media_guard", args: "", callers: [], helper: true },
  {
    name: "media_register",
    args: "workspace_id uuid, file_name text, mime text, source text, source_ref text, multipart_upload_id text, part_size integer, declared_size bigint, workspace_max_bytes bigint",
    callers: ["shoutory_app"],
  },
  {
    name: "media_mark_uploaded",
    args: "workspace_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text",
    callers: ["shoutory_app"],
  },
  {
    name: "media_advance",
    args: "workspace_id uuid, asset_id uuid, from_state text, to_state text, reject_reason text, facts jsonb",
    callers: APP_WORKER,
  },
  {
    name: "media_derivative_put",
    args: "workspace_id uuid, asset_id uuid, profile text, state text, digest bytea, byte_size bigint, error text",
    callers: ["shoutory_worker"],
  },
  {
    name: "media_delete",
    args: "workspace_id uuid, asset_id uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "media_set_metadata",
    args: "workspace_id uuid, asset_id uuid, file_name text, tags text[], in_library boolean, add_tags text[], alt_text text",
    callers: ["shoutory_app"],
  },
  {
    name: "media_set_multipart",
    args: "workspace_id uuid, asset_id uuid, upload_id text, digest bytea, byte_size bigint",
    callers: ["shoutory_app"],
  },
  {
    name: "media_upload_link_set",
    args: "workspace_id uuid, asset_id uuid, link_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "media_upload_link_take", args: "link_hmac bytea", callers: ["shoutory_app"] },
  { name: "media_object_removed", args: "workspace_id uuid, asset_id uuid", callers: ["shoutory_worker"] },
  {
    name: "media_gc_candidates",
    args: "lim integer, after_asset uuid",
    callers: ["shoutory_worker"],
  },
  {
    name: "media_gc_take",
    args: "workspace_id uuid, asset_id uuid, arm text",
    callers: ["shoutory_worker"],
  },
  { name: "media_gc_due", args: "workspaces uuid[], only_asset uuid", callers: [], helper: true },
  { name: "media_unused", args: "workspaces uuid[], only_asset uuid", callers: [], helper: true },
  { name: "media_mark_unreferenced", args: "lim integer", callers: ["shoutory_worker"] },
  { name: "operation_media_lock", args: "p_ws uuid, p_version uuid, p_op uuid", callers: [] },
  { name: "operation_media_pin", args: "p_ws uuid, p_op uuid, p_version uuid", callers: [] },
  {
    name: "sent_profile",
    args: "snapshot jsonb, channel uuid, locale text, media text",
    callers: [],
    helper: true,
  },
  { name: "post_media_guard", args: "", callers: [] },
  { name: "ledger_guard", args: "", callers: [] },
  { name: "ledger_settled_guard", args: "", callers: [] },
  {
    name: "ledger_add_evidence",
    args: "workspace_id uuid, operation_id uuid, part integer, kind text, level text, outcome_kind text, refs jsonb",
    callers: [],
    helper: true,
  },
  {
    name: "record_evidence",
    args: "workspace_id uuid, operation_id uuid, kind text, level text, outcome_kind text, refs jsonb",
    callers: ["shoutory_worker"],
  },
  { name: "ledger_caller", args: "", callers: [], helper: true },
  { name: "admit_due_targets", args: "p_limit integer, p_providers jsonb", callers: ["shoutory_worker"] },
  {
    name: "operation_line_place",
    args: "p_ws uuid, p_op uuid, p_step double precision, p_limit integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "claim_operations",
    args: "p_queue text, p_limit integer, p_owner text",
    callers: ["shoutory_worker"],
  },
  {
    name: "bucket_take_scoped",
    args: "p_key text, p_scope text, p_capacity integer, p_window_seconds integer, p_cost integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "bucket_pause",
    args: "p_key text, p_scope text, p_until timestamp with time zone, p_reason text",
    callers: ["shoutory_worker"],
  },
  { name: "sweep_expired_leases", args: "p_providers jsonb", callers: ["shoutory_worker"] },
  { name: "sweep_due_moves", args: "p_live_providers jsonb", callers: ["shoutory_worker"] },
  { name: "sweep_blocked_moves", args: "", callers: ["shoutory_worker"] },
  { name: "sweep_leases", args: "p_providers jsonb", callers: ["shoutory_worker"] },
  { name: "sweep_reconnects", args: "", callers: ["shoutory_worker"] },
  { name: "ledger_unproven", args: "p_ws uuid, p_op uuid", callers: [], helper: true },
  { name: "ledger_due_move", args: "p_ws uuid, p_id uuid", callers: [], helper: true },
  { name: "ledger_prelock", args: "p_ws uuid, p_op uuid", callers: [], helper: true },
  {
    name: "ledger_removals_to_continue",
    args: "p_limit integer, p_providers jsonb",
    callers: [],
    helper: true,
    planCacheMode: "force_custom_plan",
  },
  {
    name: "ledger_part_proven",
    args: "p_ws uuid, p_op uuid",
    callers: [],
    helper: true,
    planCacheMode: "force_custom_plan",
  },
  {
    name: "ledger_lock_part",
    args: "p_ws uuid, p_op uuid",
    callers: [],
    helper: true,
    planCacheMode: "force_custom_plan",
  },
  {
    name: "ledger_apply_part_proof",
    args: "p_ws uuid, p_op uuid, p_publish boolean",
    callers: [],
    helper: true,
    planCacheMode: "force_custom_plan",
  },
  {
    name: "ledger_window_start",
    args: "p_ws uuid, p_variant uuid, p_due timestamp with time zone, p_publish_now boolean",
    callers: [],
    helper: true,
  },
  {
    name: "ledger_skip",
    args: "p_ws uuid, p_op uuid, p_state text, p_token bigint",
    callers: [],
    helper: true,
  },
  {
    name: "ledger_lock_target",
    args: "p_ws uuid, p_op uuid, p_state text, p_token bigint",
    callers: [],
    helper: true,
  },
  {
    name: "ledger_refusals",
    args: "p_ws uuid, p_op uuid, OUT refused integer, OUT refused_uploads integer, OUT last_refused boolean",
    callers: ["shoutory_worker"],
    helper: true,
  },
  { name: "ledger_rollup", args: "p_ws uuid, p_variant uuid, p_fired text", callers: [], helper: true },
  {
    name: "ledger_thread_parts",
    args: "p_ws uuid, p_version uuid, p_channel uuid, p_locale text",
    callers: [],
    helper: true,
  },
  {
    name: "ledger_insert_follow_up",
    args: "p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_queue text, p_kind text, p_part integer, p_parent uuid, p_marker text, p_requested_by uuid, p_lease integer, p_version uuid, p_hash bytea, p_refused boolean",
    callers: [],
    helper: true,
  },
  {
    name: "ledger_admit_target",
    args: "p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_kind text, p_part integer, p_parent uuid, p_due timestamp with time zone, p_missed boolean, p_requested_by uuid, p_lease integer, p_version uuid, p_marker text, p_pin boolean, p_reserve boolean, p_audit text, p_request text, p_ip bytea, p_grant uuid",
    callers: [],
    helper: true,
  },
  { name: "approval_needs_grant", args: "p_ws uuid, p_variant uuid, p_kind text, p_asker uuid", callers: [] },
  { name: "approval_ask_set", args: "p_ws uuid, p_post uuid, p_needs_policy boolean", callers: [] },
  { name: "approval_may_cancel", args: "p_ws uuid, p_asker uuid", callers: [] },
  { name: "approval_marked", args: "p_ws uuid, p_user uuid", callers: [] },
  { name: "approval_coverage", args: "p_ws uuid, p_post uuid, p_kind text, p_second uuid", callers: [] },
  { name: "approval_budget_held", args: "p_ws uuid, p_variant uuid", callers: [] },
  { name: "approval_budget_waiting", args: "p_ws uuid[], p_variants uuid[]", callers: [], helper: true },
  { name: "approval_needing_grant", args: "p_variants uuid[]", callers: [] },
  { name: "approval_admission_check", args: "p_ws uuid, p_variant uuid, p_kind text", callers: [] },
  {
    name: "approval_take_grant",
    args: "p_ws uuid, p_variant uuid, p_kind text, p_version uuid, p_part integer, p_grant uuid, p_asker uuid",
    callers: [],
  },
  { name: "approval_consume_grant", args: "p_ws uuid, p_grant uuid, p_operation uuid", callers: [] },
  { name: "media_held", args: "p_ws uuid, p_version uuid", callers: APP_WORKER, helper: true },
  {
    name: "variant_held",
    args: "p_ws uuid, p_variant uuid, p_version uuid",
    callers: APP_WORKER,
    helper: true,
  },
  { name: "operations_priority", args: "", callers: [], helper: true },
  { name: "operations_rollup", args: "", callers: [] },
  { name: "operations_usage", args: "", callers: [] },
  { name: "operations_budget", args: "", callers: [] },
  {
    name: "operation_attempt_start",
    args: "p_ws uuid, p_op uuid, p_token bigint, p_owner text, p_step text, p_quotas jsonb",
    callers: ["shoutory_worker"],
  },
  {
    name: "operation_attempt_finish",
    args: "p_ws uuid, p_attempt uuid, p_token bigint, p_result jsonb",
    callers: ["shoutory_worker"],
  },
  {
    name: "operation_record_progress",
    args: "p_ws uuid, p_op uuid, p_token bigint, p_cursor text, p_refs jsonb, p_poll_in integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "resolve_operation",
    args: "p_ws uuid, p_op uuid, p_kind text, p_args jsonb",
    callers: ["shoutory_app"],
  },
  {
    name: "resume_target_parts",
    args: "p_ws uuid, p_post uuid, p_channel uuid, p_variant uuid",
    callers: ["shoutory_app"],
  },
  { name: "ledger_state_counts", args: "", callers: ["shoutory_app"] },
  { name: "confirmed_publishes", args: "p_org uuid", callers: [], helper: true },
  { name: "confirmation_candidate", args: "p_ws uuid, p_op uuid", callers: ["shoutory_worker"] },
  { name: "first_post_confirmed", args: "p_ws uuid", callers: ["shoutory_app"] },
  { name: "confirming_operations", args: "p_ws uuid", callers: ["shoutory_app"] },
  { name: "activation_metrics", args: "", callers: ["shoutory_app"] },
  {
    name: "claim_polls",
    args: "p_queue text, p_limit integer, p_owner text, p_lease_seconds integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "claim_reconciles",
    args: "p_queue text, p_limit integer, p_owner text, p_lease_seconds integer, p_class_e_kinds text[]",
    callers: ["shoutory_worker"],
  },
  {
    name: "heartbeat",
    args: "p_id uuid, p_token bigint, p_owner text, p_extend_seconds integer",
    callers: ["shoutory_worker"],
  },
  { name: "operation_cancel", args: "workspace_id uuid, operation_id uuid", callers: ["shoutory_app"] },
  { name: "operation_insert", args: "workspace_id uuid, fields jsonb, actor text", callers: [] },
  {
    name: "operation_transition",
    args: "workspace_id uuid, operation_id uuid, token bigint, from_state text, to_state text, actor text, changes jsonb",
    callers: ["shoutory_worker"],
  },
  {
    name: "post_apply_draft",
    args: "workspace_id uuid, post_id uuid, draft jsonb",
    callers: [],
    helper: true,
  },
  { name: "post_variant_body", args: "element jsonb", callers: ["shoutory_app"], helper: true },
  {
    name: "variant_sent_body",
    args: "p_ws uuid, p_variant uuid",
    callers: ["shoutory_app"],
    helper: true,
    planCacheMode: "force_generic_plan",
  },
  { name: "post_variant_stored", args: "workspace_id uuid, variant_id uuid", callers: [], helper: true },
  {
    name: "post_variant_changed",
    args: "p_ws uuid, p_channel uuid, p_locale text, p_frozen uuid, p_current uuid",
    callers: [],
    helper: true,
  },
  {
    name: "post_guard_variant",
    args: "workspace_id uuid, variant_id uuid, dropped boolean",
    callers: [],
    helper: true,
  },
  { name: "post_version_named", args: "p_ws uuid, p_post uuid, p_version uuid", callers: [], helper: true },
  {
    name: "post_write_version",
    args: "workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, kind text",
    callers: [],
    helper: true,
  },
  {
    name: "post_create",
    args: "workspace_id uuid, snapshot jsonb, snapshot_hash bytea, origin_hint text",
    callers: ["shoutory_app"],
  },
  {
    name: "post_autosave",
    args: "workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "post_save",
    args: "workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "post_restore",
    args: "workspace_id uuid, post_id uuid, expected_version uuid, source_version uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "permission_enter_any",
    args: "fname text, ws uuid, caller uuid, need text",
    callers: [],
    helper: true,
  },
  {
    name: "request_workspace_export",
    args: "p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "request_user_export",
    args: "p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "workspace_export_claim",
    args: "p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "workspace_export_page",
    args: "p_export uuid, p_workspace uuid, p_table text, p_after text, p_limit integer",
    callers: ["shoutory_worker"],
  },
  { name: "user_export_read", args: "p_export uuid", callers: APP_WORKER },
  { name: "workspace_export_tables", args: "", callers: ["shoutory_worker"] },
  {
    name: "workspace_export_end",
    args: "p_export uuid, p_generation integer, p_ready boolean, p_reason text, p_bytes bigint, p_key text, p_now timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "workspace_export_extend",
    args: "p_export uuid, p_generation integer, p_now timestamp with time zone, p_lease_seconds integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "workspace_exports_expired",
    args: "p_now timestamp with time zone, p_limit integer",
    callers: ["shoutory_worker"],
  },
  { name: "workspace_export_remove", args: "p_export uuid", callers: ["shoutory_worker"] },
  {
    name: "request_erasure",
    args: "p_kind text, p_subject uuid, p_workspace uuid, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea, p_personal uuid[], p_personal_hmacs bytea[]",
    callers: ["shoutory_app"],
  },
  { name: "personal_organizations", args: "p_user uuid", callers: ["shoutory_app", "shoutory_worker"] },
  {
    name: "apply_erasure",
    args: "p_request uuid, p_now timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "request_workspace_deletion",
    args: "p_workspace uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "restore_workspace_rows",
    args: "p_workspace uuid, p_actor text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea",
    callers: [],
  },
  {
    name: "restore_workspace",
    args: "p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "request_organization_deletion",
    args: "p_organization uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "replay_ownerless_workspaces", args: "", callers: ["shoutory_worker"] },
  { name: "replay_ownerless_organizations", args: "", callers: ["shoutory_worker"] },
  { name: "workspace_owner_set", args: "p_workspace uuid, p_email text", callers: ["shoutory_owner"] },
  { name: "organization_owner_set", args: "p_organization uuid, p_email text", callers: ["shoutory_owner"] },
  {
    name: "organization_deletion_state",
    args: "p_organization uuid",
    callers: ["shoutory_app"],
  },
  {
    name: "restore_organization",
    args: "p_organization uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "purge_workspace_rows",
    args: "p_workspace uuid, p_now timestamp with time zone, p_ledger boolean, p_probe boolean, p_limit integer",
    callers: [],
  },
  { name: "purge_end_operations", args: "p_workspace uuid, p_limit integer", callers: [], helper: true },
  { name: "purge_delete_batch", args: "p_workspace uuid, p_limit integer", callers: [], helper: true },
  {
    name: "purge_probe",
    args: "p_kind text, p_subject uuid, p_now timestamp with time zone, p_limit integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "purge_workspace_apps",
    args: "p_workspace uuid, p_now timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "purge_workspace",
    args: "p_workspace uuid, p_now timestamp with time zone, p_limit integer",
    callers: ["shoutory_worker"],
  },
  {
    name: "purge_organization",
    args: "p_organization uuid, p_now timestamp with time zone, p_limit integer",
    callers: ["shoutory_worker"],
  },
  { name: "instance_admin_enter", args: "fname text", callers: [] },
  { name: "purge_revoke_begin", args: "p_workspace uuid, p_age interval", callers: ["shoutory_worker"] },
  {
    name: "erase_subject",
    args: "p_request uuid, p_now timestamp with time zone, p_replayed_ledger uuid",
    callers: [],
  },
  { name: "replay_candidates", args: "p_after text, p_limit integer", callers: ["shoutory_worker"] },
  {
    name: "replay_erase_person",
    args: "p_kind text, p_subject uuid, p_workspace uuid, p_subject_hmac bytea, p_ledger uuid, p_now timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "replay_mark_deletion",
    args: "p_kind text, p_subject uuid, p_subject_hmac bytea, p_now timestamp with time zone",
    callers: ["shoutory_worker"],
  },
  {
    name: "replay_ledger_record",
    args: "p_ledger uuid, p_kind text, p_subject_hmac bytea",
    callers: ["shoutory_worker"],
  },
  { name: "erasure_ledger_known", args: "p_ids uuid[]", callers: APP_WORKER },
  {
    name: "purge_due",
    args: "p_now timestamp with time zone, p_limit integer",
    callers: ["shoutory_worker"],
  },
  { name: "purge_overdue_count", args: "p_since timestamp with time zone", callers: APP_WORKER },
  { name: "erasure_ledger_read", args: "p_ledger uuid", callers: ["shoutory_worker"] },
  { name: "erasure_ledger_mark_written", args: "p_ledger uuid", callers: ["shoutory_worker"] },
  {
    name: "erasure_ledger_unwritten",
    args: "p_before timestamp with time zone, p_limit integer, p_after uuid",
    callers: ["shoutory_worker"],
  },
  { name: "erasure_requests_queued", args: "p_limit integer, p_after uuid", callers: ["shoutory_worker"] },
  { name: "user_suspended", args: "p_user uuid", callers: ["shoutory_auth"] },
  { name: "user_sign_in_note", args: "p_user uuid", callers: ["shoutory_auth"] },
  { name: "instance_user_list", args: "p_after uuid, p_limit integer", callers: ["shoutory_app"] },
  {
    name: "password_link_create",
    args: "p_user uuid, p_digest text, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  {
    name: "instance_user_suspend",
    args: "p_user uuid, p_suspended boolean, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
  { name: "instance_workspace_list", args: "p_after uuid, p_limit integer", callers: ["shoutory_app"] },
  {
    name: "instance_workspace_restore",
    args: "p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea",
    callers: ["shoutory_app"],
  },
];
const TENANCY_TABLES = ["organizations", "organization_members", "workspaces", "workspace_members", "roles"];
const RUNTIME_AND_OWNER_ROLES = [
  "shoutory_owner",
  "shoutory_definer",
  "shoutory_app",
  "shoutory_worker",
  "shoutory_auth",
  "shoutory_readonly",
];
// Tables outside row security on purpose: the migration ledger holds no tenant data, and the purpose registry is read
// only when policies are built, by the owner role, with no grant to any other role.
const RLS_ALLOWLIST = ["schema_migrations", "definer_purposes"];

const arrayText = (list: string[]) =>
  `(( SELECT app.job_purpose() AS job_purpose) = ANY ('{${list.join(",")}}'::text[]))`;

interface PolicyShape {
  key: string;
  name: string;
  permissive: boolean;
  roles: string[];
  using: string | null;
  check: string | null;
}

const byKey = (a: PolicyShape, b: PolicyShape) => a.key.localeCompare(b.key);

function expectedShape(row: Record<string, unknown>): PolicyShape {
  const purposes = row.purposes as string[];
  const checked = row.checked as string[];
  const command = row.command as string;
  const checks: Record<string, string> = {
    insert: arrayText(purposes),
    update: checked.length > 0 ? arrayText(checked) : "false",
  };
  return {
    key: `${row.table_name}/${command}`,
    name: `${row.table_name}_definer_${command}`,
    permissive: true,
    roles: ["shoutory_definer"],
    using: command === "insert" ? null : arrayText(purposes),
    check: checks[command] ?? null,
  };
}

async function policiesAndRegistry(pool: Pool): Promise<{ found: PolicyShape[]; expected: PolicyShape[] }> {
  const registry = await pool.query(
    `SELECT table_name, command, array_agg(purpose ORDER BY purpose COLLATE "C") AS purposes,
            coalesce(array_agg(purpose ORDER BY purpose COLLATE "C") FILTER (WHERE check_allowed), '{}') AS checked
     FROM app.definer_purposes GROUP BY table_name, command`,
  );
  const found = (await definerPolicies(pool)).map((policy) => ({
    key: `${policy.table}/${policy.command}`,
    name: policy.name,
    permissive: policy.permissive,
    roles: policy.roles,
    using: policy.using,
    check: policy.check,
  }));
  return { found: found.sort(byKey), expected: registry.rows.map(expectedShape).sort(byKey) };
}

describe("row security catalog: definers", () => {
  const owner = useOwnerPool();

  it("the functions owned by the definer role are exactly the definer matrix, at least 11", async () => {
    const found = await owner().query(
      `SELECT p.proname FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace
         AND pg_get_userbyid(p.proowner) = 'shoutory_definer' ORDER BY p.proname`,
    );
    const listed = found.rows.map((row) => row.proname as string);
    expect(listed.length).toBeGreaterThanOrEqual(11);
    expect(listed).toEqual(DEFINERS.map((d) => d.name).sort());
  });

  it("no SECURITY DEFINER function anywhere is owned by another role", async () => {
    const found = await owner().query(
      `SELECT n.nspname || '.' || p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname IN ('app', 'auth') AND pg_get_userbyid(p.proowner) <> 'shoutory_definer'`,
    );
    expect(found.rows).toEqual([]);
  });

  it.each(DEFINERS)(
    "$name has one signature, pins its search_path with pg_temp last and has the stated security",
    async (d) => {
      const found = await owner().query(
        `SELECT pg_get_function_identity_arguments(p.oid) AS args, p.prosecdef, p.proconfig
         FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname = $1`,
        [d.name],
      );
      expect(found.rows).toEqual([
        {
          args: d.args,
          prosecdef: d.helper !== true,
          proconfig: [
            `search_path=${d.helper ? "pg_catalog, pg_temp" : "pg_catalog, app, pg_temp"}`,
            ...(d.lockTimeout === undefined ? [] : [`lock_timeout=${d.lockTimeout}`]),
            ...(d.statementTimeout === undefined ? [] : [`statement_timeout=${d.statementTimeout}`]),
            ...(d.planCacheMode === undefined ? [] : [`plan_cache_mode=${d.planCacheMode}`]),
          ],
        },
      ]);
    },
  );

  it.each(DEFINERS)(
    "$name is executable by exactly its callers and the definer, never by PUBLIC",
    async (d) => {
      const found = await owner().query(`${GRANTEES} AND p.proname = $2`, ["app", d.name]);
      expect(found.rows.map((row) => row.grantee).sort()).toEqual([...d.callers, "shoutory_definer"].sort());
    },
  );

  it("each table and command has exactly one definer policy; its purpose arrays equal the registry rows; text and roles are exact", async () => {
    const { found, expected } = await policiesAndRegistry(owner());
    expect(expected.length).toBeGreaterThan(0);
    expect(found).toEqual(expected);
  });
});

describe("row security catalog: what the definer role may do to the tenancy tables", () => {
  const owner = useOwnerPool();

  it("carry one read purpose for the API definers: api_rank, not one per definer", async () => {
    const tenancy = ["workspaces", "workspace_members", "organization_members", "roles"];
    const found = await definerGrants(
      owner(),
      (grant) =>
        tenancy.includes(grant.table) &&
        /^(api_log_write|idem_begin|idem_finish|api_rank)$/.test(grant.purpose),
    );
    expect(found.map((grant) => grant.line).sort()).toEqual(
      tenancy.map((tbl) => `api_rank_select on ${tbl}`).sort(),
    );
  });

  // The definers read and create rows. The table-level DELETEs are a member's removal and the purge of a workspace or
  // an organization, which deletes under its own purpose; an UPDATE is a column grant (a member's role, and the id
  // column that the organization row lock needs), never table-wide.
  it.each([
    ["UPDATE", []],
    ["DELETE", ["organizations", "organization_members", "workspaces", "workspace_members", "roles"]],
    ["TRUNCATE", []],
  ])("the definer role holds %s on a tenancy table only where listed", async (privilege, listed) => {
    const found = await owner().query(
      `SELECT t AS tbl FROM unnest($1::text[]) AS t WHERE has_table_privilege('shoutory_definer', 'app.' || t, $2)`,
      [TENANCY_TABLES, privilege],
    );
    expect(found.rows.map((row) => row.tbl)).toEqual(listed);
  });
});

describe("row security catalog: tables and roles", () => {
  const owner = useOwnerPool();

  it("every app table has row security enabled and forced and a policy", async () => {
    const found = await owner().query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
       FROM pg_class c WHERE c.relnamespace = 'app'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
         AND c.relname <> ALL ($1) ORDER BY c.relname`,
      [RLS_ALLOWLIST],
    );
    expect(found.rows.length).toBeGreaterThanOrEqual(11);
    expect(
      found.rows.filter((row) => !row.relrowsecurity || !row.relforcerowsecurity || row.policies < 1),
    ).toEqual([]);
  });

  it.each(RUNTIME_AND_OWNER_ROLES)("%s does not bypass row security", async (role) => {
    const found = await owner().query("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [role]);
    expect(found.rows).toEqual([{ rolbypassrls: false }]);
  });
});

// A leaf read by name never passes through the parent's policies, so each leaf must have row security enabled
// and forced and no policy of its own, which denies a direct read to every role.
describe("row security catalog: audit_logs leaves", () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    await db.pool("worker").query("SELECT app.ensure_partitions()");
  });
  afterAll(() => db.drop());

  it("every audit_logs leaf has row security enabled and forced and no policy, the first leaves and a new one", async () => {
    const found = await db.pool("owner").query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
       FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'app.audit_logs'::regclass ORDER BY c.relname`,
    );
    expect(found.rows.length).toBeGreaterThanOrEqual(4);
    expect(found.rows.filter((row) => !row.relrowsecurity || !row.relforcerowsecurity)).toEqual([]);
    expect(found.rows.filter((row) => row.policies > 0)).toEqual([]);
  });

  // The owner of the leaf is the definer role: with FORCE it reads a leaf by name through no policy and sees nothing,
  // while the parent's purpose policy still shows the row it holds. Without FORCE the owner would see it.
  it("the definer role reads 1 row through the parent and 0 rows from the leaf by name", async () => {
    const counts = await withAdminClient(env, db.name, async (admin) => {
      await admin.query(
        `INSERT INTO app.audit_logs (id, at, actor_kind, actor_ref, action, resource_kind, resource_id,
           request_id, metadata, prev_hash, hash)
         VALUES (gen_random_uuid(), now(), 'user', 'leaf-test', 'post.created', 'post', 'leaf-1', 'req-leaf', '{}',
           decode(repeat('00', 32), 'hex'), decode(repeat('0a', 32), 'hex'))`,
      );
      const leaf = (await admin.query("SELECT tableoid::regclass::text AS name FROM app.audit_logs LIMIT 1"))
        .rows[0].name as string;
      await admin.query("BEGIN");
      await admin.query("SET LOCAL ROLE shoutory_definer");
      await admin.query("SELECT set_config('app.job_purpose', 'audit_chain_check', true)");
      const viaParent = await admin.query("SELECT count(*)::int AS n FROM app.audit_logs");
      const viaLeaf = await admin.query(`SELECT count(*)::int AS n FROM ${leaf}`);
      await admin.query("ROLLBACK");
      return { parent: viaParent.rows[0].n, leaf: viaLeaf.rows[0].n };
    });
    expect(counts).toEqual({ parent: 1, leaf: 0 });
  });
});
