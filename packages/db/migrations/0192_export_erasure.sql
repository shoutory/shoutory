-- A workspace Owner or Admin exports the workspace data; a custom role may hold the code too. Deleting a workspace stays
-- the Owner-only workspace.danger code. The roles guard refuses a write of a built-in role, so it is switched off for
-- the backfill statement alone.
CREATE POLICY permission_codes_data_export_seed ON app.permission_codes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('data.export', 4, false);
DROP POLICY permission_codes_data_export_seed ON app.permission_codes;
CREATE POLICY roles_builtin_permission_backfill ON app.roles FOR ALL TO CURRENT_USER
  USING (workspace_id IS NULL) WITH CHECK (workspace_id IS NULL);
ALTER TABLE app.roles DISABLE TRIGGER roles_guard;
DO $$
DECLARE
  changed integer;
BEGIN
  UPDATE app.roles SET permissions = array_append(permissions, 'data.export')
    WHERE workspace_id IS NULL AND key IN ('owner', 'admin') AND NOT ('data.export' = ANY (permissions));
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 2 THEN
    RAISE EXCEPTION 'expected to grant data.export to the built-in Owner and Admin, changed %', changed;
  END IF;
END
$$;
ALTER TABLE app.roles ENABLE TRIGGER roles_guard;
DROP POLICY roles_builtin_permission_backfill ON app.roles;

-- A person's suspension and last sign-in. Only a definer writes the suspension; the sign-in time is written by the
-- authentication role when it makes a session.
ALTER TABLE auth."user" ADD COLUMN suspended_at timestamptz;
ALTER TABLE auth."user" ADD COLUMN last_sign_in_at timestamptz;

-- The archive a workspace had when its deletion was requested, which a restore puts back.
ALTER TABLE app.workspaces ADD COLUMN archived_before_deletion timestamptz;
GRANT SELECT (suspended_at, last_sign_in_at, name, email, created_at) ON auth."user" TO shoutory_definer;
GRANT UPDATE (suspended_at, last_sign_in_at) ON auth."user" TO shoutory_definer;
GRANT SELECT (user_agent, expires_at, created_at, user_id) ON auth.session TO shoutory_definer;

-- An erased person's decisions and the audit rows keep opaque ids only: the two foreign keys that tied a decision to
-- a client's claimed identity and to a grant would refuse deleting either, and neither was ever validated.
-- shoutory:accepted-lock the constraint is dropped on a table the erasure itself reads only through definers
ALTER TABLE app.approval_decisions DROP CONSTRAINT approval_decisions_claimed_identity_fkey;
-- shoutory:accepted-lock the constraint is dropped on a table the erasure itself reads only through definers
ALTER TABLE app.approval_decisions DROP CONSTRAINT approval_decisions_portal_grant_fkey;

-- What a workspace asked to export, built by a job into files in storage and kept for 7 days. `scope` user rows hold a
-- person's own export. Rows are written only by the definers below.
CREATE TABLE app.data_export_jobs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  scope text NOT NULL CHECK (scope IN ('workspace', 'user')),
  workspace_id uuid REFERENCES app.workspaces (id),
  user_id uuid REFERENCES auth."user" (id) ON DELETE CASCADE,
  -- Erasing the person who asked leaves the row, so the sweep still removes its files at day 7.
  requested_by uuid REFERENCES auth."user" (id) ON DELETE SET NULL,
  state text NOT NULL CHECK (state IN ('queued', 'generating', 'ready', 'failed')),
  reason text CHECK (reason IN ('lease_expired', 'failed', 'too_large', 'not_permitted')),
  byte_size bigint,
  object_key text CHECK (char_length(object_key) <= 256),
  lease_expires_at timestamptz NOT NULL,
  -- Counts the claims: a job that lost its claim holds an older number and can no longer end or extend the export.
  claim_generation integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CONSTRAINT data_export_jobs_subject_check CHECK (
    (scope = 'workspace' AND workspace_id IS NOT NULL AND user_id IS NULL)
    OR (scope = 'user' AND workspace_id IS NULL AND user_id IS NOT NULL))
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX data_export_jobs_workspace_idx ON app.data_export_jobs (workspace_id, created_at) WHERE workspace_id IS NOT NULL;
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX data_export_jobs_user_idx ON app.data_export_jobs (user_id) WHERE user_id IS NOT NULL;
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX data_export_jobs_requested_by_idx ON app.data_export_jobs (requested_by);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX data_export_jobs_expiry_idx ON app.data_export_jobs (expires_at);
ALTER TABLE app.data_export_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.data_export_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY data_export_jobs_select ON app.data_export_jobs FOR SELECT TO shoutory_app
  USING (workspace_id = ANY ((SELECT app.ws_ids())::uuid[])
    OR (scope = 'user' AND user_id = (SELECT app.principal_id())));
GRANT SELECT ON app.data_export_jobs TO shoutory_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.data_export_jobs TO shoutory_definer;

-- A request to erase a person or a client contact, or to delete a workspace or an organization. `subject_hmac` is the
-- keyed digest of the subject's id made by the API with the instance pepper; the database never sees the pepper.
CREATE TABLE app.erasure_requests (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  subject_kind text NOT NULL CHECK (subject_kind IN ('user', 'portal_contact', 'workspace', 'organization')),
  subject_id uuid NOT NULL,
  workspace_id uuid,
  requested_by uuid NOT NULL,
  subject_hmac bytea NOT NULL CHECK (octet_length(subject_hmac) = 32),
  state text NOT NULL CHECK (state IN ('queued', 'applied', 'grace', 'cancelled', 'purged')),
  created_at timestamptz NOT NULL,
  ended_at timestamptz
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX erasure_requests_open_idx ON app.erasure_requests (subject_kind, subject_id) WHERE state IN ('queued', 'grace');
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX erasure_requests_workspace_idx ON app.erasure_requests (workspace_id) WHERE workspace_id IS NOT NULL;
SELECT app.apply_rls_template('app.erasure_requests'::regclass, 'I');
GRANT SELECT, INSERT, UPDATE ON app.erasure_requests TO shoutory_definer;

-- What was erased, with no personal data: the kind and the keyed digest of the subject's id. Each row is copied to a
-- storage object outside the backups through the outbox, so a restore of an older backup erases the subject again.
CREATE TABLE app.erasure_ledger (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  kind text NOT NULL CHECK (kind IN ('person', 'workspace', 'organization')),
  subject_hmac bytea NOT NULL CHECK (octet_length(subject_hmac) = 32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  written_at timestamptz
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX erasure_ledger_unwritten_idx ON app.erasure_ledger (created_at) WHERE written_at IS NULL;
SELECT app.apply_rls_template('app.erasure_ledger'::regclass, 'I');
GRANT SELECT, INSERT, UPDATE ON app.erasure_ledger TO shoutory_definer;

-- Every table with a workspace or an organization column is purged with its workspace or organization, exported with
-- it, or exempt with a reason. `export_columns` is the per-column allowlist of an exported table and `purge_rank` the
-- order a purge deletes in, children before the rows they reference.
CREATE TABLE app.tenant_data_catalog (
  table_name text PRIMARY KEY,
  scope text NOT NULL CHECK (scope IN ('workspace', 'organization')),
  exported boolean NOT NULL,
  purged boolean NOT NULL,
  exempt_reason text CHECK (char_length(exempt_reason) BETWEEN 1 AND 200),
  export_columns text[],
  purge_rank integer,
  CONSTRAINT tenant_data_catalog_disposition_check CHECK ((exempt_reason IS NOT NULL) = (NOT exported AND NOT purged)),
  CONSTRAINT tenant_data_catalog_columns_check CHECK ((export_columns IS NOT NULL) = exported)
);
ALTER TABLE app.tenant_data_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenant_data_catalog FORCE ROW LEVEL SECURITY;
-- Row security is forced, so the migration owner reads and writes the catalog only under this policy, which is dropped
-- once the purge order and the grants that follow the catalog are made.
CREATE POLICY tenant_data_catalog_seed ON app.tenant_data_catalog FOR ALL TO shoutory_owner
  USING (true) WITH CHECK (true);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns) VALUES
  ('approval_decisions', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'request_id', 'step_no', 'decider_kind', 'decider_id', 'decision', 'cycle', 'claimed_identity_id', 'comment', 'fingerprint', 'created_at', 'portal_grant_id']),
  ('approval_grants', 'workspace', false, true, NULL, NULL),
  ('approval_policies', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'active', 'allow_owner_override', 'deletes_need_approval', 'covered_origins', 'version', 'created_at', 'updated_at']),
  ('approval_policy_steps', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'policy_id', 'step_no', 'kind', 'role_key', 'min_approvals']),
  ('approval_requests', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'post_id', 'version_id', 'kind', 'policy_id', 'policy_version', 'step_plan', 'state', 'closed_reason', 'current_step', 'cycle', 'variant_fingerprints', 'requested_by', 'created_at', 'updated_at']),
  ('approval_step_approvers', 'workspace', true, true, NULL, ARRAY['workspace_id', 'step_id', 'user_id']),
  ('approval_step_portal_contacts', 'workspace', true, true, NULL, ARRAY['workspace_id', 'step_id', 'portal_contact_id']),
  ('audit_exports', 'workspace', false, true, NULL, NULL),
  ('audit_heads', 'workspace', false, false, 'kept with the audit log it signs: audit retention ends them', NULL),
  ('audit_logs', 'workspace', false, false, 'kept: audit retention ends its rows, never a purge', NULL),
  ('bot_claims', 'workspace', false, true, NULL, NULL),
  ('campaigns', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'name', 'colour', 'archived_at', 'version', 'created_at', 'updated_at']),
  ('channel_capability_snapshots', 'workspace', false, true, NULL, NULL),
  ('channel_credentials', 'workspace', false, true, NULL, NULL),
  ('channels', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'provider_id', 'account_kind', 'provider_account_id', 'instance_host', 'display_name', 'handle', 'nickname', 'avatar', 'connection_state', 'state_reason', 'health', 'health_checked_at', 'disconnected_at', 'reconnect_deadline', 'token_expires_at', 'capability_epoch', 'disabled_from_state', 'connected_via_share_link_id']),
  ('client_review_items', 'workspace', false, true, NULL, NULL),
  ('connect_challenges', 'workspace', false, true, NULL, NULL),
  ('content_comments', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'post_id', 'version_id', 'anchor', 'visibility', 'author_kind', 'author_id', 'body', 'suggestion', 'applied_version_id', 'resolved_at', 'created_at']),
  ('data_export_jobs', 'workspace', false, true, NULL, NULL),
  ('digest_runs', 'workspace', false, true, NULL, NULL),
  ('email_outbox', 'workspace', false, true, NULL, NULL),
  ('erasure_requests', 'workspace', false, false, 'the record that a deletion was asked and its purge ran: ids and a keyed digest only', NULL),
  ('evergreen_items', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'pool_id', 'post_id', 'source_version_id', 'last_used_at', 'uses', 'created_at']),
  ('evergreen_pools', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'queue_id', 'min_gap_days', 'created_by', 'version', 'last_fill_at', 'last_fill_status', 'created_at', 'updated_at']),
  ('hashtag_groups', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'name', 'tags', 'version', 'created_by', 'created_at', 'updated_at']),
  ('idea_posts', 'workspace', true, true, NULL, ARRAY['workspace_id', 'idea_id', 'post_id', 'created_at']),
  ('ideas', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'title', 'body', 'status', 'version', 'created_by', 'created_at', 'updated_at']),
  ('idempotency_keys', 'workspace', false, true, NULL, NULL),
  ('import_jobs', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'created_by', 'file_name', 'file_sha256', 'state', 'total_rows', 'valid_rows', 'invalid_rows', 'imported_rows', 'failed_rows', 'created_at', 'updated_at']),
  ('import_rows', 'workspace', false, true, NULL, NULL),
  ('invitations', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'email', 'role_id', 'expires_at', 'accepted_at', 'accepted_by', 'revoked_at', 'invited_by']),
  ('labels', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'name', 'colour', 'version', 'created_at', 'updated_at']),
  ('link_shortener_configs', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'kind', 'endpoint', 'url_field', 'auth_header', 'response_path', 'generation', 'created_by', 'created_at', 'updated_at']),
  ('media_assets', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'object_key', 'file_name', 'mime', 'byte_size', 'width', 'height', 'duration_ms', 'codec_facts', 'sha256', 'state', 'reject_reason', 'in_library', 'tags', 'source', 'source_ref', 'created_by', 'created_at', 'deleted_at', 'object_removed_at', 'unreferenced_since']),
  ('media_derivatives', 'workspace', false, true, NULL, NULL),
  ('media_uploads', 'workspace', false, true, NULL, NULL),
  ('mention_cache', 'workspace', false, true, NULL, NULL),
  ('notification_deliveries', 'workspace', false, true, NULL, NULL),
  ('notification_preferences', 'workspace', true, true, NULL, ARRAY['workspace_id', 'member_id', 'event_type', 'channel', 'enabled', 'digest_frequency', 'digest_local_time', 'digest_tz', 'updated_at']),
  ('notification_targets', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'kind', 'name', 'event_groups', 'generation', 'consecutive_failures', 'failing_since', 'last_error_code', 'created_at', 'updated_at']),
  ('notifications', 'workspace', false, true, NULL, NULL),
  ('oauth_flows', 'workspace', false, true, NULL, NULL),
  ('operation_attempts', 'workspace', false, true, NULL, NULL),
  ('operation_evidence', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'operation_id', 'part_index', 'kind', 'level', 'outcome_kind', 'external_id', 'permalink', 'observed_at', 'source']),
  ('operation_media', 'workspace', false, true, NULL, NULL),
  ('operation_resolutions', 'workspace', false, true, NULL, NULL),
  ('operations', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'target_kind', 'variant_id', 'reply_target_id', 'moderation_target_id', 'channel_id', 'provider_id', 'queue', 'kind', 'part_index', 'depends_on_operation_id', 'state', 'effect', 'reason_code', 'due_at', 'lateness_deadline', 'blocked_since', 'blocked_total', 'frozen_version_id', 'approval_grant_id', 'heartbeat_at', 'lease_seconds', 'step_cursor', 'provider_refs', 'next_attempt_at', 'next_check_at', 'poll_deadline', 'processing_deadline', 'unverified_until', 'next_escalation_at', 'attempt_count', 'external_id', 'supersedes_operation_id', 'superseded_by_operation_id', 'requested_by', 'created_at', 'updated_at', 'settled_at', 'sweep_skip_until', 'priority']),
  ('organization_branding', 'organization', false, true, NULL, NULL),
  ('organization_invitations', 'organization', false, true, NULL, NULL),
  ('organization_key_salts', 'organization', false, true, NULL, NULL),
  ('organization_members', 'organization', false, true, NULL, NULL),
  ('organization_sso_domains', 'organization', false, true, NULL, NULL),
  ('outbox', 'workspace', false, true, NULL, NULL),
  ('portal_contact_identities', 'workspace', false, true, NULL, NULL),
  ('portal_contacts', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'email', 'display_name', 'locale', 'status', 'created_at']),
  ('portal_decision_ips', 'workspace', false, true, NULL, NULL),
  ('portal_grants', 'workspace', false, true, NULL, NULL),
  ('post_labels', 'workspace', true, true, NULL, ARRAY['workspace_id', 'post_id', 'label_id', 'created_at']),
  ('post_media', 'workspace', true, true, NULL, ARRAY['workspace_id', 'variant_id', 'position', 'media_id', 'alt_text', 'crop']),
  ('post_variants', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'post_id', 'channel_id', 'locale', 'post_type', 'text', 'parts', 'settings', 'schedule_state', 'local_due', 'due_tz', 'due_at', 'frozen_version_id', 'presence', 'external_id', 'permalink', 'published_at', 'created_at', 'updated_at', 'publish_now', 'due_disambiguation']),
  ('post_versions', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'post_id', 'version_no', 'kind', 'snapshot', 'snapshot_hash', 'created_by', 'created_at']),
  ('posts', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'author_kind', 'author_id', 'origin', 'status', 'targets_total', 'targets_published', 'targets_published_not_live', 'current_version_id', 'first_due_at', 'published_at', 'deleted_at', 'created_at', 'updated_at', 'queue_id', 'queue_slot_at', 'recurrence_rule_id', 'occurrence_local', 'campaign_id', 'evergreen_item_id']),
  ('provider_quota_ledger', 'workspace', false, true, NULL, NULL),
  ('queue_channels', 'workspace', true, true, NULL, ARRAY['workspace_id', 'queue_id', 'channel_id']),
  ('queue_slot_claims', 'workspace', false, true, NULL, NULL),
  ('queue_slots', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'queue_id', 'weekday', 'local_time']),
  ('queues', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'name', 'tz', 'paused_at', 'version', 'created_at', 'updated_at']),
  ('recurrence_rules', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'template_post_id', 'name', 'rule', 'local_time', 'tz', 'starts_on', 'active', 'pause_reason', 'last_expanded_local', 'version', 'created_by', 'created_at', 'updated_at']),
  ('roles', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'key', 'name', 'permissions', 'archived_at']),
  ('rss_feed_channels', 'workspace', true, true, NULL, ARRAY['workspace_id', 'feed_id', 'channel_id']),
  ('rss_feeds', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'url', 'mode', 'interval_minutes', 'etag', 'last_modified', 'failures', 'next_fetch_at', 'last_fetched_at', 'last_status', 'last_counts', 'active', 'pause_reason', 'notice_streak', 'created_by', 'version', 'created_at', 'updated_at']),
  ('rss_items', 'workspace', false, true, NULL, NULL),
  ('share_link_connect', 'workspace', false, true, NULL, NULL),
  ('share_link_devices', 'workspace', false, true, NULL, NULL),
  ('share_link_items', 'workspace', false, true, NULL, NULL),
  ('share_links', 'workspace', false, true, NULL, NULL),
  ('short_links', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'post_id', 'variant_id', 'original', 'shortened', 'created_at']),
  ('snippets', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'kind', 'name', 'body', 'version', 'created_by', 'created_at', 'updated_at']),
  ('sso_group_mappings', 'organization', false, true, NULL, NULL),
  ('sso_identity', 'organization', false, true, NULL, NULL),
  ('sso_providers', 'organization', false, true, NULL, NULL),
  ('sso_session_tokens', 'organization', false, true, NULL, NULL),
  ('sync_cursors', 'workspace', false, true, NULL, NULL),
  ('templates', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'name', 'snapshot', 'version', 'created_by', 'created_at', 'updated_at']),
  ('usage_reservations', 'workspace', false, true, NULL, NULL),
  ('utm_presets', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'name', 'source', 'medium', 'campaign', 'content', 'term', 'created_by', 'created_at', 'updated_at']),
  ('workspace_branding', 'workspace', true, true, NULL, ARRAY['workspace_id', 'logo_media_id', 'primary_light', 'on_primary_light', 'primary_dark', 'on_primary_dark', 'created_at', 'updated_at']),
  ('workspace_key_salts', 'workspace', false, true, NULL, NULL),
  ('workspace_members', 'workspace', true, true, NULL, ARRAY['id', 'workspace_id', 'user_id', 'role_id', 'status']),
  ('workspaces', 'organization', true, true, NULL, ARRAY['id', 'organization_id', 'name', 'slug', 'colour', 'avatar', 'default_tz', 'lateness_tolerance', 'region', 'deletion_requested_at', 'archived_at', 'week_start', 'weekend_days', 'portal_default_locale', 'audit_retention_months']);

-- The purge order: a table is deleted before every table whose foreign key refuses its rows going away. A foreign key
-- that is nulled first by the purge (a post's recurrence rule, a workspace's avatar) is not an edge.
DO $$
DECLARE
  rank integer := 0;
  moved integer;
BEGIN
  CREATE TEMP TABLE purge_edges ON COMMIT DROP AS
    SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent
    FROM pg_constraint AS c
    WHERE c.contype = 'f' AND c.confdeltype IN ('a', 'r') AND c.conrelid <> c.confrelid
      AND c.connamespace = 'app'::regnamespace
      AND NOT (c.conrelid = 'app.posts'::regclass AND c.confrelid = 'app.recurrence_rules'::regclass)
      AND NOT (c.conrelid = 'app.workspaces'::regclass AND c.confrelid = 'app.media_assets'::regclass);
  UPDATE app.tenant_data_catalog SET purge_rank = NULL;
  LOOP
    UPDATE app.tenant_data_catalog AS t SET purge_rank = rank
      WHERE t.purged AND t.purge_rank IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM purge_edges AS e
          JOIN app.tenant_data_catalog AS child ON 'app.' || child.table_name = e.child
          WHERE e.parent = 'app.' || t.table_name AND child.purged AND child.purge_rank IS NULL);
    GET DIAGNOSTICS moved = ROW_COUNT;
    EXIT WHEN moved = 0;
    rank := rank + 1;
  END LOOP;
  IF EXISTS (SELECT 1 FROM app.tenant_data_catalog WHERE purged AND purge_rank IS NULL) THEN
    RAISE EXCEPTION 'the purge order has a cycle: %',
      (SELECT string_agg(table_name, ', ') FROM app.tenant_data_catalog WHERE purged AND purge_rank IS NULL);
  END IF;
END
$$;

-- Every exported column exists, so a rename can never leave the allowlist naming nothing.
DO $$
DECLARE
  bad text;
BEGIN
  SELECT t.table_name || '.' || c.col INTO bad FROM app.tenant_data_catalog AS t, unnest(t.export_columns) AS c (col)
    WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns AS i
      WHERE i.table_schema = 'app' AND i.table_name = t.table_name AND i.column_name = c.col) LIMIT 1;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'the export names a missing column: %', bad; END IF;
END
$$;

GRANT SELECT ON app.tenant_data_catalog TO shoutory_definer;
CALL app.grant_purposes('tenant_data_catalog', 'SELECT', ARRAY['export_run', 'purge_rows']);

-- The purposes of this slice, one policy per table and command. Deletion and export reach every catalog table, so
-- the grants follow the catalog; the outbox is owned by the definer and gets its policies below.
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN SELECT table_name FROM app.tenant_data_catalog WHERE purged AND table_name <> 'outbox' LOOP
    EXECUTE format('GRANT SELECT, DELETE ON app.%I TO shoutory_definer', t);
    CALL app.grant_purposes(t, 'SELECT', ARRAY['purge_rows']);
    CALL app.grant_purposes(t, 'DELETE', ARRAY['purge_rows']);
  END LOOP;
  FOR t IN SELECT table_name FROM app.tenant_data_catalog WHERE exported LOOP
    EXECUTE format('GRANT SELECT ON app.%I TO shoutory_definer', t);
    CALL app.grant_purposes(t, 'SELECT', ARRAY['export_run']);
  END LOOP;
END
$$;
DROP POLICY tenant_data_catalog_seed ON app.tenant_data_catalog;

GRANT UPDATE (recurrence_rule_id) ON app.posts TO shoutory_definer;
GRANT UPDATE (avatar, deletion_requested_at, archived_at, archived_before_deletion) ON app.workspaces TO shoutory_definer;
GRANT UPDATE (deletion_requested_at) ON app.organizations TO shoutory_definer;
GRANT DELETE ON app.organizations TO shoutory_definer;
GRANT UPDATE (state, reason_code, last_actor) ON app.operations TO shoutory_definer;
GRANT SELECT ON app.operations, app.feature_flag_overrides, app.instance_admins TO shoutory_definer;
GRANT SELECT, DELETE ON app.feature_flag_overrides TO shoutory_definer;
GRANT SELECT ON app.organization_members, app.workspace_members, app.roles, app.portal_contacts,
  app.portal_contact_identities, app.approval_decisions, app.posts TO shoutory_definer;

-- tenancy_lock and the permission helpers read and lock the organization, the workspace and the members, so each
-- purpose that enters a workspace reads and locks them.
GRANT UPDATE (state, revoking_since) ON app.channel_credentials TO shoutory_definer;
CALL app.grant_purposes('channel_credentials', 'UPDATE', ARRAY['purge_revoke']);
CALL app.grant_purposes('channel_credentials', 'SELECT', ARRAY['purge_revoke']);
CALL app.grant_purposes('channels', 'SELECT', ARRAY['purge_revoke']);
CALL app.grant_purposes('posts', 'UPDATE', ARRAY['purge_rows']);
CALL app.grant_purposes('post_variants', 'UPDATE', ARRAY['purge_rows']);
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['purge_rows', 'deletion_request', 'export_request', 'erasure_request']);
CALL app.grant_purposes('organizations', 'UPDATE', ARRAY['purge_rows', 'deletion_request', 'export_request', 'erasure_request']);
CALL app.grant_purposes('organizations', 'SELECT', ARRAY['purge_rows', 'deletion_request', 'erasure_request', 'erasure_apply', 'export_request']);
CALL app.grant_purposes('organizations', 'DELETE', ARRAY['purge_rows']);
CALL app.grant_purposes('operations', 'UPDATE', ARRAY['purge_rows']);
CALL app.grant_purposes('feature_flag_overrides', 'SELECT', ARRAY['purge_rows']);
CALL app.grant_purposes('feature_flag_overrides', 'DELETE', ARRAY['purge_rows']);

CALL app.grant_purposes('data_export_jobs', 'SELECT', ARRAY['export_request', 'export_run', 'export_sweep']);
CALL app.grant_purposes('data_export_jobs', 'INSERT', ARRAY['export_request']);
CALL app.grant_purposes('data_export_jobs', 'UPDATE', ARRAY['export_run']);
CALL app.grant_purposes('data_export_jobs', 'DELETE', ARRAY['export_sweep']);

CALL app.grant_purposes('erasure_requests', 'SELECT', ARRAY['erasure_request', 'erasure_apply', 'deletion_request', 'purge_rows']);
CALL app.grant_purposes('erasure_requests', 'INSERT', ARRAY['erasure_request', 'erasure_apply', 'deletion_request']);
CALL app.grant_purposes('erasure_requests', 'UPDATE', ARRAY['erasure_apply', 'deletion_request', 'purge_rows']);
CALL app.grant_purposes('erasure_ledger', 'INSERT', ARRAY['erasure_apply', 'purge_rows']);
CALL app.grant_purposes('erasure_ledger', 'SELECT', ARRAY['erasure_apply', 'purge_rows']);
CALL app.grant_purposes('erasure_ledger', 'UPDATE', ARRAY['erasure_apply']);

CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['export_request', 'erasure_request', 'erasure_apply', 'deletion_request', 'instance_admin', 'replay_ownerless']);
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['replay_ownerless']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['replay_ownerless']);
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['export_request', 'erasure_request', 'erasure_apply', 'deletion_request', 'instance_admin', 'user_export_read']);
CALL app.grant_purposes('workspace_members', 'DELETE', ARRAY['erasure_apply']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['export_request', 'export_run', 'erasure_request', 'erasure_apply', 'deletion_request', 'user_export_read']);
CALL app.grant_purposes('organization_members', 'DELETE', ARRAY['erasure_apply']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['export_request', 'erasure_request', 'deletion_request', 'user_export_read']);
CALL app.grant_purposes('invitations', 'SELECT', ARRAY['erasure_apply']);
CALL app.grant_purposes('invitations', 'DELETE', ARRAY['erasure_apply']);
CALL app.grant_purposes('organization_invitations', 'SELECT', ARRAY['erasure_apply']);
CALL app.grant_purposes('organization_invitations', 'DELETE', ARRAY['erasure_apply']);
CALL app.grant_purposes('portal_contacts', 'SELECT', ARRAY['erasure_request', 'erasure_apply']);
CALL app.grant_purposes('portal_contacts', 'DELETE', ARRAY['erasure_apply']);
CALL app.grant_purposes('portal_contact_identities', 'SELECT', ARRAY['erasure_apply']);
CALL app.grant_purposes('approval_decisions', 'SELECT', ARRAY['erasure_apply']);
CALL app.grant_purposes('portal_decision_ips', 'SELECT', ARRAY['erasure_apply']);
CALL app.grant_purposes('portal_decision_ips', 'DELETE', ARRAY['erasure_apply']);
CALL app.grant_purposes('instance_admins', 'SELECT', ARRAY['instance_admin']);
CALL app.grant_purposes('posts', 'SELECT', ARRAY['instance_admin']);
CALL app.grant_purposes('operations', 'SELECT', ARRAY['instance_admin']);

SET ROLE shoutory_definer;

-- The outbox and the audit log are owned by the definer: their policies are written as the definer.
CREATE POLICY export_request_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'export_request');
CREATE POLICY erasure_apply_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'erasure_apply');
CREATE POLICY purge_rows_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'purge_rows');
CREATE POLICY purge_rows_select ON app.outbox FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'purge_rows');
CREATE POLICY purge_rows_delete ON app.outbox FOR DELETE TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'purge_rows');
CREATE POLICY user_export_read_select ON app.audit_logs FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'user_export_read');

-- The guard that keeps an archived workspace read-only lets the purge write its avatar and delete it.
CREATE OR REPLACE FUNCTION app.workspace_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NOT NULL
     AND (SELECT app.job_purpose()) IS DISTINCT FROM 'purge_rows' THEN
    RAISE EXCEPTION 'workspace_guard: workspace_archived' USING ERRCODE = 'SH409';
  END IF;
  RETURN NEW;
END
$$;

-- The code-checked entry of the export and the deletion: like permission_enter, but a workspace in its deletion grace
-- (which is archived) still answers, because a grace is when a workspace is exported and restored.
CREATE FUNCTION app.permission_enter_any(fname text, ws uuid, caller uuid, need text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held text[] := app.member_permissions(ws, caller);
BEGIN
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  PERFORM app.tenancy_lock(ws);
  held := app.member_permissions(ws, caller);
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF NOT need = ANY (held) THEN RAISE EXCEPTION '%: rank too low', fname USING ERRCODE = 'SH403'; END IF;
END
$$;

-- The export of one workspace: any member holding data.export asks, a job builds the files and keeps them 7 days.
CREATE FUNCTION app.request_workspace_export(p_workspace uuid, p_now timestamptz, p_request_id text, p_ip_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id constant uuid := uuidv7();
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'export_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'request_workspace_export: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter_any('request_workspace_export', p_workspace, caller, 'data.export');
  IF (SELECT count(*) FROM app.data_export_jobs AS j
      WHERE j.workspace_id = p_workspace AND j.expires_at > p_now) >= 20 THEN
    RAISE EXCEPTION 'request_workspace_export: limit_reached' USING ERRCODE = '54000';
  END IF;
  INSERT INTO app.data_export_jobs (id, scope, workspace_id, requested_by, state, lease_expires_at, created_at, expires_at)
    VALUES (new_id, 'workspace', p_workspace, caller, 'queued', p_now + interval '10 minutes', p_now,
      p_now + interval '7 days');
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_workspace, 'export.requested', jsonb_build_object('export_id', new_id));
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_workspace;
  PERFORM app.audit_append(p_workspace, org, 'user', caller::text, 'export.requested', 'data_export', new_id::text,
    p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

-- A person's own export; the file is built by the same job and read back only by that person.
CREATE FUNCTION app.request_user_export(p_now timestamptz, p_request_id text, p_ip_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'export_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'request_user_export: refused' USING ERRCODE = '42501';
  END IF;
  IF (SELECT count(*) FROM app.data_export_jobs AS j WHERE j.user_id = caller AND j.expires_at > p_now) >= 20 THEN
    RAISE EXCEPTION 'request_user_export: limit_reached' USING ERRCODE = '54000';
  END IF;
  INSERT INTO app.data_export_jobs (id, scope, user_id, requested_by, state, lease_expires_at, created_at, expires_at)
    VALUES (new_id, 'user', caller, caller, 'queued', p_now + interval '10 minutes', p_now, p_now + interval '7 days');
  INSERT INTO app.outbox (type, payload) VALUES ('export.requested', jsonb_build_object('export_id', new_id));
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text, 'export.requested', 'data_export', new_id::text,
    p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

-- The job takes an export that is queued (or whose lease ended) and re-reads that the person who asked still may.
CREATE FUNCTION app.workspace_export_claim(p_export uuid, p_workspace uuid, p_now timestamptz, p_lease_seconds integer)
RETURNS TABLE (scope text, workspace_id uuid, user_id uuid, generation integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  j app.data_export_jobs;
  taken integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_claim: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  SELECT x.* INTO j FROM app.data_export_jobs AS x WHERE x.id = p_export FOR UPDATE;
  IF FOUND AND j.expires_at > p_now AND (j.state = 'queued' OR (j.state = 'generating' AND j.lease_expires_at < p_now))
     AND j.workspace_id IS NOT DISTINCT FROM p_workspace THEN
    IF j.scope = 'workspace' AND (j.requested_by IS NULL
         OR NOT app.has_permission(j.workspace_id, j.requested_by, 'data.export')) THEN
      UPDATE app.data_export_jobs AS x SET state = 'failed', reason = 'not_permitted' WHERE x.id = p_export;
    ELSE
      UPDATE app.data_export_jobs AS x SET state = 'generating', claim_generation = x.claim_generation + 1,
        lease_expires_at = p_now + make_interval(secs => p_lease_seconds) WHERE x.id = p_export
        RETURNING x.claim_generation INTO taken;
      RETURN QUERY SELECT j.scope, j.workspace_id, j.user_id, taken;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- One batch of an exported table's rows, as the allowlisted columns, in key order after the last key the job wrote.
CREATE FUNCTION app.workspace_export_page(p_export uuid, p_workspace uuid, p_table text, p_after text, p_limit integer)
RETURNS TABLE (row_key text, data jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  j app.data_export_jobs;
  cat app.tenant_data_catalog;
  keys text[];
  key_expr text;
  filter_col text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_page: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  SELECT x.* INTO j FROM app.data_export_jobs AS x
    WHERE x.id = p_export AND x.workspace_id = p_workspace AND x.scope = 'workspace' AND x.state = 'generating'
      AND x.expires_at > clock_timestamp();
  SELECT c.* INTO cat FROM app.tenant_data_catalog AS c WHERE c.table_name = p_table AND c.exported;
  IF j.id IS NULL OR cat.table_name IS NULL THEN
    RAISE EXCEPTION 'workspace_export_page: refused' USING ERRCODE = '42501';
  END IF;
  SELECT array_agg(a.attname ORDER BY k.ord) INTO keys
    FROM pg_index AS i
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k (attnum, ord)
    JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE i.indrelid = ('app.' || quote_ident(p_table))::regclass AND i.indisprimary;
  key_expr := CASE WHEN keys IS NULL THEN 'md5(t::text)'
    ELSE (SELECT 'concat_ws(''|'', ' || string_agg('t.' || quote_ident(c) || '::text', ', ') || ')' FROM unnest(keys) AS c) END;
  filter_col := CASE WHEN p_table = 'workspaces' THEN 'id' ELSE 'workspace_id' END;
  RETURN QUERY EXECUTE format(
    'SELECT s.k, s.d FROM (SELECT (%s) COLLATE "C" AS k, (SELECT coalesce(jsonb_object_agg(e.key, e.value), ''{}''::jsonb)
        FROM jsonb_each(to_jsonb(t)) AS e WHERE e.key = ANY ($3)) AS d FROM app.%I AS t WHERE t.%I = $1) AS s
      WHERE ($2::text IS NULL OR s.k > ($2::text COLLATE "C")) ORDER BY s.k LIMIT %s',
    key_expr, p_table, filter_col, least(greatest(coalesce(p_limit, 100), 1), 1000))
    USING p_workspace, p_after, cat.export_columns;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The tables a workspace export writes, from the catalog, so the job names none of them itself.
CREATE FUNCTION app.workspace_export_tables()
RETURNS TABLE (table_name text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_tables: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  RETURN QUERY SELECT c.table_name FROM app.tenant_data_catalog AS c
    WHERE c.exported AND (c.scope = 'workspace' OR c.table_name = 'workspaces') ORDER BY c.table_name;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A person's own data: profile, memberships, own sessions and own audit actions, never workspace content or a secret.
-- The person reads it, or the export job once it has claimed it.
CREATE FUNCTION app.user_export_read(p_export uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  j app.data_export_jobs;
  result jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'export_run', true);
  SELECT x.* INTO j FROM app.data_export_jobs AS x WHERE x.id = p_export AND x.scope = 'user';
  IF j.id IS NULL OR j.expires_at <= clock_timestamp()
     OR NOT ((app.principal_kind() = 'user' AND caller = j.user_id)
          OR (app.principal_kind() = 'job' AND prior = 'workspace_export' AND j.state = 'generating')) THEN
    RAISE EXCEPTION 'user_export_read: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'user_export_read', true);
  SELECT jsonb_build_object(
    'profile', (SELECT jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email, 'created_at', u.created_at,
      'last_sign_in_at', u.last_sign_in_at) FROM auth."user" AS u WHERE u.id = j.user_id),
    'workspace_memberships', coalesce((SELECT jsonb_agg(jsonb_build_object('workspace_id', m.workspace_id,
      'role', r.key, 'status', m.status) ORDER BY m.workspace_id)
      FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id WHERE m.user_id = j.user_id), '[]'),
    'organization_memberships', coalesce((SELECT jsonb_agg(jsonb_build_object('organization_id', m.organization_id,
      'role', m.org_role) ORDER BY m.organization_id) FROM app.organization_members AS m
      WHERE m.user_id = j.user_id), '[]'),
    'sessions', coalesce((SELECT jsonb_agg(jsonb_build_object('created_at', s.created_at, 'expires_at', s.expires_at,
      'user_agent', s.user_agent) ORDER BY s.created_at) FROM auth.session AS s WHERE s.user_id = j.user_id), '[]'),
    'audit_actions', coalesce((SELECT jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action,
      'workspace_id', l.workspace_id, 'resource_kind', l.resource_kind, 'resource_id', l.resource_id)
      ORDER BY l.at, l.id) FROM (SELECT * FROM app.audit_logs AS a WHERE a.actor_kind = 'user'
        AND a.actor_ref = j.user_id::text ORDER BY a.at DESC, a.id DESC LIMIT 5000) AS l), '[]'),
    'avatar_key', 'users/' || j.user_id::text || '/avatar.webp')
  INTO result;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN result;
END
$$;

-- Only the job that holds the current claim may end the export; false means the claim was lost and nothing changed.
CREATE FUNCTION app.workspace_export_end(
  p_export uuid, p_generation integer, p_ready boolean, p_reason text, p_bytes bigint, p_key text, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_end: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  UPDATE app.data_export_jobs AS x SET state = CASE WHEN p_ready THEN 'ready' ELSE 'failed' END,
    reason = p_reason, byte_size = p_bytes, object_key = p_key, expires_at = p_now + interval '7 days'
  WHERE x.id = p_export AND x.state = 'generating' AND x.claim_generation = p_generation;
  held := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

-- The holder of the claim pushes its lease forward between tables; false means the claim was lost.
CREATE FUNCTION app.workspace_export_extend(p_export uuid, p_generation integer, p_now timestamptz, p_lease_seconds integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_extend: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  UPDATE app.data_export_jobs AS x SET lease_expires_at = p_now + make_interval(secs => p_lease_seconds)
  WHERE x.id = p_export AND x.state = 'generating' AND x.claim_generation = p_generation;
  held := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

-- The exports whose files are due to go: past their 7 days, and failed ones a week old.
CREATE FUNCTION app.workspace_exports_expired(p_now timestamptz, p_limit integer)
RETURNS TABLE (id uuid, object_key text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_exports_expired: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_sweep', true);
  RETURN QUERY SELECT e.id, e.object_key FROM app.data_export_jobs AS e WHERE e.expires_at < p_now
    ORDER BY e.expires_at, e.id LIMIT least(greatest(p_limit, 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The row goes only after its file did, so a file is never left without a row that names it.
CREATE FUNCTION app.workspace_export_remove(p_export uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_remove: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_sweep', true);
  DELETE FROM app.data_export_jobs AS x WHERE x.id = p_export AND x.expires_at < clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A person erases themself, or a holder of portal.manage erases a client contact of the workspace. The erasure itself
-- is applied by a job; a sole Owner is refused, naming what they own.
CREATE FUNCTION app.request_erasure(
  p_kind text, p_subject uuid, p_workspace uuid, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id uuid := uuidv7();
  org uuid;
  owned_workspaces text;
  owned_organizations text;
BEGIN
  PERFORM set_config('app.job_purpose', 'erasure_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR p_kind NOT IN ('user', 'portal_contact') THEN
    RAISE EXCEPTION 'request_erasure: refused' USING ERRCODE = '42501';
  END IF;
  IF p_kind = 'user' THEN
    IF p_subject IS DISTINCT FROM caller THEN RAISE EXCEPTION 'request_erasure: refused' USING ERRCODE = '42501'; END IF;
    SELECT string_agg(m.workspace_id::text, ', ' ORDER BY m.workspace_id) INTO owned_workspaces
      FROM app.workspace_members AS m
      WHERE m.user_id = caller AND 'workspace.danger' = ANY (app.member_permissions(m.workspace_id, caller));
    SELECT string_agg(m.organization_id::text, ', ' ORDER BY m.organization_id) INTO owned_organizations
      FROM app.organization_members AS m WHERE m.user_id = caller AND m.org_role = 'owner'
        AND NOT EXISTS (SELECT 1 FROM app.organization_members AS o
          WHERE o.organization_id = m.organization_id AND o.org_role = 'owner' AND o.user_id <> caller);
    IF owned_workspaces IS NOT NULL OR owned_organizations IS NOT NULL THEN
      RAISE EXCEPTION 'request_erasure: sole_owner workspaces=% organizations=%',
        coalesce(owned_workspaces, 'none'), coalesce(owned_organizations, 'none') USING ERRCODE = 'SH409';
    END IF;
  ELSE
    PERFORM app.permission_enter('request_erasure', p_workspace, caller, 'portal.manage');
    IF NOT EXISTS (SELECT 1 FROM app.portal_contacts AS c WHERE c.workspace_id = p_workspace AND c.id = p_subject) THEN
      RAISE EXCEPTION 'request_erasure: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  -- The same subject asked twice has one request: the queued one is answered again.
  SELECT e.id INTO new_id FROM app.erasure_requests AS e
    WHERE e.subject_kind = p_kind AND e.subject_id = p_subject AND e.state = 'queued' LIMIT 1;
  IF FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN new_id;
  END IF;
  new_id := uuidv7();
  INSERT INTO app.erasure_requests (id, subject_kind, subject_id, workspace_id, requested_by, subject_hmac, state, created_at)
    VALUES (new_id, p_kind, p_subject, CASE WHEN p_kind = 'portal_contact' THEN p_workspace END, caller,
      p_subject_hmac, 'queued', clock_timestamp());
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_workspace;
  PERFORM app.audit_append(CASE WHEN p_kind = 'portal_contact' THEN p_workspace END,
    CASE WHEN p_kind = 'portal_contact' THEN org END, 'user', caller::text, 'erasure.requested', 'erasure_request',
    new_id::text, p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

-- The erasure of one request, in one transaction: the subject's identity rows go, no decision or audit row is touched,
-- and the ledger row and the outbox row that copies it out of the backups are written together.
-- A replay after a restore passes the id of the ledger object it found, so the row it records is that entry and no new
-- object is written.
CREATE FUNCTION app.erase_subject(p_request uuid, p_now timestamptz, p_replayed_ledger uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r app.erasure_requests;
  ledger_id uuid;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  SELECT x.* INTO r FROM app.erasure_requests AS x WHERE x.id = p_request FOR UPDATE;
  IF NOT FOUND OR r.state <> 'queued' OR r.subject_kind NOT IN ('user', 'portal_contact') THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  IF r.subject_kind = 'user' THEN
    DELETE FROM app.workspace_members AS m WHERE m.user_id = r.subject_id;
    DELETE FROM app.organization_members AS m WHERE m.user_id = r.subject_id;
    DELETE FROM app.invitations AS i WHERE i.invited_by = r.subject_id OR i.accepted_by = r.subject_id;
    DELETE FROM app.organization_invitations AS i WHERE i.invited_by = r.subject_id OR i.accepted_by = r.subject_id;
    DELETE FROM auth."user" AS u WHERE u.id = r.subject_id;
  ELSE
    DELETE FROM app.portal_decision_ips AS p WHERE p.workspace_id = r.workspace_id AND p.decision_id IN (
      SELECT d.id FROM app.approval_decisions AS d WHERE d.workspace_id = r.workspace_id AND d.decider_kind = 'portal'
        AND (d.decider_id = r.subject_id OR d.claimed_identity_id IN (
          SELECT i.id FROM app.portal_contact_identities AS i
          WHERE i.workspace_id = r.workspace_id AND i.portal_contact_id = r.subject_id)));
    DELETE FROM app.portal_contacts AS c WHERE c.workspace_id = r.workspace_id AND c.id = r.subject_id;
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = r.workspace_id;
  END IF;
  IF p_replayed_ledger IS NULL THEN
    INSERT INTO app.erasure_ledger (kind, subject_hmac) VALUES ('person', r.subject_hmac) RETURNING id INTO ledger_id;
    INSERT INTO app.outbox (type, payload) VALUES ('erasure.ledger_written', jsonb_build_object('ledger_id', ledger_id));
  ELSE
    INSERT INTO app.erasure_ledger (id, kind, subject_hmac, written_at)
      VALUES (p_replayed_ledger, 'person', r.subject_hmac, clock_timestamp()) ON CONFLICT (id) DO NOTHING;
  END IF;
  UPDATE app.erasure_requests AS x SET state = 'applied', ended_at = p_now WHERE x.id = r.id;
  PERFORM app.audit_append(r.workspace_id, org, 'job', 'erasure', 'erasure.applied', 'erasure_request', r.id::text,
    'erasure-' || r.id::text, NULL, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.apply_erasure(p_request uuid, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'apply_erasure: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.erase_subject(p_request, p_now, NULL);
END
$$;

-- After a restore of an older backup the erasure ledger objects, which live outside the backups, name subjects the
-- database still holds. The replay finds them by the keyed digest of their ids and erases them again.
CREATE FUNCTION app.replay_candidates(p_after text, p_limit integer)
RETURNS TABLE (sort_key text, kind text, subject_id uuid, workspace_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'replay_candidates: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY
    SELECT s.k, s.kind, s.id, s.ws FROM (
      SELECT 'a' || u.id::text AS k, 'user'::text AS kind, u.id AS id, NULL::uuid AS ws FROM auth."user" AS u
      UNION ALL SELECT 'b' || c.id::text, 'portal_contact', c.id, c.workspace_id FROM app.portal_contacts AS c
      UNION ALL SELECT 'c' || w.id::text, 'workspace', w.id, NULL::uuid FROM app.workspaces AS w
      UNION ALL SELECT 'd' || o.id::text, 'organization', o.id, NULL::uuid FROM app.organizations AS o) AS s
    WHERE p_after IS NULL OR s.k > p_after ORDER BY s.k LIMIT least(greatest(p_limit, 1), 5000);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.replay_erase_person(
  p_kind text, p_subject uuid, p_workspace uuid, p_subject_hmac bytea, p_ledger uuid, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  new_id constant uuid := uuidv7();
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure_replay' OR p_kind NOT IN ('user', 'portal_contact') THEN
    RAISE EXCEPTION 'replay_erase_person: refused' USING ERRCODE = '42501';
  END IF;
  -- The erasure was owed and done once already, so a workspace the backup still shows with this person as its Owner
  -- is left without one for the operator to assign; the Owner guard allows that in a transaction of this purpose only.
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  INSERT INTO app.erasure_requests (id, subject_kind, subject_id, workspace_id, requested_by, subject_hmac, state, created_at)
    VALUES (new_id, p_kind, p_subject, p_workspace, p_subject, p_subject_hmac, 'queued', p_now);
  PERFORM app.erase_subject(new_id, p_now, p_ledger);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The Owner guard of the workspace members, with one exception: the replay of an erasure after a restore.
CREATE OR REPLACE FUNCTION app.workspace_owner_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  spaces constant uuid[] := CASE TG_OP
    WHEN 'DELETE' THEN ARRAY[OLD.workspace_id]
    WHEN 'INSERT' THEN ARRAY[NEW.workspace_id]
    ELSE ARRAY[OLD.workspace_id, NEW.workspace_id] END;
  bad uuid;
BEGIN
  IF TG_OP = 'DELETE' AND app.principal_kind() = 'job' AND prior = 'erasure_replay' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.job_purpose', 'workspace_owner_guard', true);
  SELECT g.id INTO bad FROM unnest(spaces) AS g (id)
    WHERE EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = g.id)
      AND (SELECT count(*) FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
           WHERE m.workspace_id = g.id AND r.workspace_id IS NULL AND r.key = 'owner') <> 1
    LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'workspace % must have exactly one owner', bad USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

-- The workspaces that have no Owner, which is what a replay may leave behind; the restore report lists them.
CREATE FUNCTION app.replay_ownerless_workspaces()
RETURNS TABLE (workspace_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'replay_ownerless_workspaces: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'replay_ownerless', true);
  RETURN QUERY SELECT w.id FROM app.workspaces AS w
    WHERE NOT EXISTS (SELECT 1 FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
                      WHERE m.workspace_id = w.id AND r.workspace_id IS NULL AND r.key = 'owner')
    ORDER BY w.id LIMIT 1000;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A workspace or organization the ledger names is put straight past its grace; the purge job then removes its objects
-- and rows as for any other.
CREATE FUNCTION app.replay_mark_deletion(p_kind text, p_subject uuid, p_subject_hmac bytea, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  past constant timestamptz := p_now - interval '31 days';
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' OR p_kind NOT IN ('workspace', 'organization') THEN
    RAISE EXCEPTION 'replay_mark_deletion: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF p_kind = 'workspace' THEN
    UPDATE app.workspaces AS w SET archived_before_deletion = w.archived_at, archived_at = NULL
      WHERE w.id = p_subject AND w.archived_at IS NOT NULL AND w.deletion_requested_at IS NULL;
    UPDATE app.workspaces AS w SET deletion_requested_at = past, archived_at = past
      WHERE w.id = p_subject AND w.deletion_requested_at IS NULL;
  ELSE
    UPDATE app.workspaces AS w SET archived_before_deletion = w.archived_at, archived_at = NULL
      WHERE w.organization_id = p_subject AND w.archived_at IS NOT NULL AND w.deletion_requested_at IS NULL;
    UPDATE app.workspaces AS w SET deletion_requested_at = past, archived_at = past
      WHERE w.organization_id = p_subject AND w.deletion_requested_at IS NULL;
    UPDATE app.organizations AS o SET deletion_requested_at = past WHERE o.id = p_subject;
  END IF;
  INSERT INTO app.erasure_requests (subject_kind, subject_id, requested_by, subject_hmac, state, created_at)
    VALUES (p_kind, p_subject, p_subject, p_subject_hmac, 'grace', past);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.replay_ledger_record(p_ledger uuid, p_kind text, p_subject_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'replay_ledger_record: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  INSERT INTO app.erasure_ledger (id, kind, subject_hmac, written_at)
    VALUES (p_ledger, p_kind, p_subject_hmac, clock_timestamp()) ON CONFLICT (id) DO NOTHING;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Which of the ledger objects found in storage the database already holds: the API refuses traffic while it lacks one.
CREATE FUNCTION app.erasure_ledger_known(p_ids uuid[])
RETURNS TABLE (id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_ledger_known: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY SELECT l.id FROM app.erasure_ledger AS l WHERE l.id = ANY (p_ids);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The deletion of a workspace: the Owner types its name, the workspace is read-only and closed to clients for 30 days
-- (it is archived with the request, which every admission, share, portal and write path already refuses), and a
-- restore within the grace reopens it.
CREATE FUNCTION app.request_workspace_deletion(
  p_workspace uuid, p_typed_name text, p_now timestamptz, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  w record;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'request_workspace_deletion: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter_any('request_workspace_deletion', p_workspace, caller, 'workspace.danger');
  SELECT x.name, x.organization_id, x.deletion_requested_at, x.archived_at INTO w
    FROM app.workspaces AS x WHERE x.id = p_workspace FOR UPDATE;
  IF w.name IS DISTINCT FROM p_typed_name THEN
    RAISE EXCEPTION 'request_workspace_deletion: typed_name' USING ERRCODE = '22023';
  END IF;
  IF w.deletion_requested_at IS NULL THEN
    IF w.archived_at IS NOT NULL THEN
      UPDATE app.workspaces AS x SET archived_before_deletion = x.archived_at, archived_at = NULL
        WHERE x.id = p_workspace;
    END IF;
    UPDATE app.workspaces AS x SET deletion_requested_at = p_now, archived_at = p_now WHERE x.id = p_workspace;
    INSERT INTO app.erasure_requests (subject_kind, subject_id, workspace_id, requested_by, subject_hmac, state, created_at)
      VALUES ('workspace', p_workspace, p_workspace, caller, p_subject_hmac, 'grace', p_now);
    PERFORM app.audit_append(p_workspace, w.organization_id, 'user', caller::text, 'workspace.deletion_requested',
      'workspace', p_workspace::text, p_request_id, p_ip_hmac, '{}'::jsonb);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(w.deletion_requested_at, p_now) + interval '30 days';
END
$$;

CREATE FUNCTION app.restore_workspace_rows(p_workspace uuid, p_actor text, p_now timestamptz, p_request_id text,
  p_ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  w record;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  SELECT x.organization_id, x.deletion_requested_at INTO w FROM app.workspaces AS x WHERE x.id = p_workspace FOR UPDATE;
  IF w.deletion_requested_at IS NULL OR p_now >= w.deletion_requested_at + interval '30 days' THEN
    RAISE EXCEPTION 'restore_workspace: not_in_grace' USING ERRCODE = 'SH409';
  END IF;
  -- A workspace of an organization in its deletion comes back only with the organization.
  IF EXISTS (SELECT 1 FROM app.organizations AS o WHERE o.id = w.organization_id AND o.deletion_requested_at IS NOT NULL) THEN
    RAISE EXCEPTION 'restore_workspace: organization_in_deletion' USING ERRCODE = 'SH409';
  END IF;
  -- Two steps, because the guard refuses a change from one archived time to another: the grace ends, then the archive
  -- the workspace had before the request is put back.
  UPDATE app.workspaces AS x SET deletion_requested_at = NULL, archived_at = NULL WHERE x.id = p_workspace;
  UPDATE app.workspaces AS x SET archived_at = x.archived_before_deletion, archived_before_deletion = NULL
    WHERE x.id = p_workspace AND x.archived_before_deletion IS NOT NULL;
  UPDATE app.erasure_requests AS e SET state = 'cancelled', ended_at = p_now
    WHERE e.subject_kind = 'workspace' AND e.subject_id = p_workspace AND e.state = 'grace';
  PERFORM app.audit_append(p_workspace, w.organization_id, 'user', p_actor, 'workspace.deletion_restored', 'workspace',
    p_workspace::text, p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.restore_workspace(p_workspace uuid, p_now timestamptz, p_request_id text, p_ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'restore_workspace: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter_any('restore_workspace', p_workspace, caller, 'workspace.danger');
  PERFORM app.restore_workspace_rows(p_workspace, caller::text, p_now, p_request_id, p_ip_hmac);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The deletion of an organization: its Owner types its name, and every workspace of it enters its own grace at once.
CREATE FUNCTION app.request_organization_deletion(
  p_organization uuid, p_typed_name text, p_now timestamptz, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  o record;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_organization AND m.user_id = caller AND m.org_role = 'owner') THEN
    RAISE EXCEPTION 'request_organization_deletion: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.name, x.type, x.deletion_requested_at INTO o FROM app.organizations AS x WHERE x.id = p_organization FOR UPDATE;
  IF o.type = 'personal' THEN
    RAISE EXCEPTION 'request_organization_deletion: personal' USING ERRCODE = '22023';
  END IF;
  IF o.name IS DISTINCT FROM p_typed_name THEN
    RAISE EXCEPTION 'request_organization_deletion: typed_name' USING ERRCODE = '22023';
  END IF;
  IF o.deletion_requested_at IS NULL THEN
    UPDATE app.workspaces AS x SET archived_before_deletion = x.archived_at, archived_at = NULL
      WHERE x.organization_id = p_organization AND x.archived_at IS NOT NULL AND x.deletion_requested_at IS NULL;
    UPDATE app.workspaces AS x SET deletion_requested_at = p_now, archived_at = p_now
      WHERE x.organization_id = p_organization AND x.deletion_requested_at IS NULL;
    UPDATE app.organizations AS x SET deletion_requested_at = p_now WHERE x.id = p_organization;
    INSERT INTO app.erasure_requests (subject_kind, subject_id, requested_by, subject_hmac, state, created_at)
      VALUES ('organization', p_organization, caller, p_subject_hmac, 'grace', p_now);
    PERFORM app.audit_append(NULL, p_organization, 'user', caller::text, 'organization.deletion_requested',
      'organization', p_organization::text, p_request_id, p_ip_hmac, '{}'::jsonb);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(o.deletion_requested_at, p_now) + interval '30 days';
END
$$;

-- When the deletion of an organization was asked, or null; only its Owner may ask, as for the request itself.
CREATE FUNCTION app.organization_deletion_state(p_organization uuid)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  requested timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_organization AND m.user_id = caller AND m.org_role = 'owner') THEN
    RAISE EXCEPTION 'organization_deletion_state: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.deletion_requested_at INTO requested FROM app.organizations AS x WHERE x.id = p_organization;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN requested;
END
$$;

CREATE FUNCTION app.restore_organization(p_organization uuid, p_now timestamptz, p_request_id text, p_ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  requested timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_organization AND m.user_id = caller AND m.org_role = 'owner') THEN
    RAISE EXCEPTION 'restore_organization: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.deletion_requested_at INTO requested FROM app.organizations AS x WHERE x.id = p_organization FOR UPDATE;
  IF requested IS NULL OR p_now >= requested + interval '30 days' THEN
    RAISE EXCEPTION 'restore_organization: not_in_grace' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.workspaces AS x SET deletion_requested_at = NULL, archived_at = NULL
    WHERE x.organization_id = p_organization AND x.deletion_requested_at = requested;
  UPDATE app.workspaces AS x SET archived_at = x.archived_before_deletion, archived_before_deletion = NULL
    WHERE x.organization_id = p_organization AND x.archived_before_deletion IS NOT NULL
      AND x.deletion_requested_at IS NULL;
  UPDATE app.organizations AS x SET deletion_requested_at = NULL WHERE x.id = p_organization;
  UPDATE app.erasure_requests AS e SET state = 'cancelled', ended_at = p_now
    WHERE e.subject_kind = 'organization' AND e.subject_id = p_organization AND e.state = 'grace';
  PERFORM app.audit_append(NULL, p_organization, 'user', caller::text, 'organization.deletion_restored',
    'organization', p_organization::text, p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The rows of one workspace after its grace, children before the rows they reference and the salt last. Operations
-- that may have had an effect hold the purge: it answers `waiting` and the job asks again; operations that had none
-- are ended first. A purge of a workspace that no longer exists answers `gone`.
CREATE FUNCTION app.purge_workspace_rows(p_workspace uuid, p_now timestamptz, p_ledger boolean, p_probe boolean)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  w record;
  t text;
  subject bytea;
  ledger_id uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  SELECT x.organization_id, x.deletion_requested_at INTO w FROM app.workspaces AS x WHERE x.id = p_workspace FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'gone';
  END IF;
  IF w.deletion_requested_at IS NULL OR p_now < w.deletion_requested_at + interval '30 days' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'not_due';
  END IF;
  -- Ending an operation writes its post and variant, so they are locked first, in rank order.
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_workspace FOR UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_workspace FOR UPDATE;
  UPDATE app.posts AS p SET recurrence_rule_id = NULL WHERE p.workspace_id = p_workspace AND p.recurrence_rule_id IS NOT NULL;
  UPDATE app.operations AS o SET state = 'cancelled', reason_code = 'workspace_deleted', last_actor = 'S'
    WHERE o.workspace_id = p_workspace AND o.effect = 'none'
      AND o.state IN ('pending', 'claimed', 'processing', 'retry_wait', 'paused', 'blocked_reconnect');
  IF EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_workspace
      AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'waiting';
  END IF;
  -- A probe stops here: the job deletes the objects of a workspace that is ready, and only then asks for the rows.
  IF p_probe THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'ready';
  END IF;
  SELECT e.subject_hmac INTO subject FROM app.erasure_requests AS e
    WHERE e.subject_kind = 'workspace' AND e.subject_id = p_workspace AND e.state = 'grace'
    ORDER BY e.id DESC LIMIT 1;
  UPDATE app.workspaces AS x SET avatar = NULL WHERE x.id = p_workspace AND x.avatar IS NOT NULL;
  FOR t IN SELECT c.table_name FROM app.tenant_data_catalog AS c
      WHERE c.scope = 'workspace' AND c.purged AND c.table_name <> 'workspace_key_salts'
      ORDER BY c.purge_rank, c.table_name LOOP
    EXECUTE format('DELETE FROM app.%I WHERE workspace_id = $1', t) USING p_workspace;
  END LOOP;
  UPDATE app.erasure_requests AS e SET state = 'purged', ended_at = p_now
    WHERE e.subject_kind = 'workspace' AND e.subject_id = p_workspace AND e.state = 'grace';
  DELETE FROM app.feature_flag_overrides AS f WHERE f.scope = 'workspace' AND f.scope_id = p_workspace;
  DELETE FROM app.workspace_key_salts AS s WHERE s.workspace_id = p_workspace;
  DELETE FROM app.workspaces AS x WHERE x.id = p_workspace;
  IF p_ledger THEN
    INSERT INTO app.erasure_ledger (kind, subject_hmac) VALUES ('workspace', coalesce(subject, decode(repeat('00', 32), 'hex')))
      RETURNING id INTO ledger_id;
    INSERT INTO app.outbox (type, payload) VALUES ('erasure.ledger_written', jsonb_build_object('ledger_id', ledger_id));
  END IF;
  PERFORM app.audit_append(p_workspace, w.organization_id, 'job', 'purge', 'workspace.purged', 'workspace',
    p_workspace::text, 'purge-' || p_workspace::text, NULL, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'purged';
END
$$;

CREATE FUNCTION app.purge_workspace(p_workspace uuid, p_now timestamptz)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_workspace: refused' USING ERRCODE = '42501';
  END IF;
  RETURN app.purge_workspace_rows(p_workspace, p_now, true, false);
END
$$;

-- Moves every live credential of the workspace to `revoking` and answers the channels whose token the provider still has
-- to be asked to end; a token that was ended is destroyed and no longer listed. The job asks the providers outside any
-- transaction and the salt, which opens the tokens, is deleted only after every one is settled.
CREATE FUNCTION app.purge_revoke_begin(p_workspace uuid)
RETURNS TABLE (channel_id uuid, provider_id text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_revoke_begin: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_revoke', true);
  UPDATE app.channel_credentials AS k SET state = 'revoking', revoking_since = clock_timestamp()
    WHERE k.workspace_id = p_workspace AND k.state IN ('active', 'read_only');
  RETURN QUERY SELECT DISTINCT k.channel_id, c.provider_id FROM app.channel_credentials AS k
    JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
    WHERE k.workspace_id = p_workspace AND k.state = 'revoking'
      AND k.kind IN ('channel_token', 'bot_token', 'webhook_url');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Whether each workspace of a purge is ready for its rows to go: effect-free operations are ended, and one that may
-- have had an effect makes it `waiting`. A workspace or organization that is not due answers `not_due`.
CREATE FUNCTION app.purge_probe(p_kind text, p_subject uuid, p_now timestamptz)
RETURNS TABLE (workspace_id uuid, outcome text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ws uuid;
  ids uuid[];
  org_due timestamptz;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_probe: refused' USING ERRCODE = '42501';
  END IF;
  IF p_kind = 'workspace' THEN
    workspace_id := p_subject;
    outcome := app.purge_workspace_rows(p_subject, p_now, false, true);
    RETURN NEXT;
  ELSIF p_kind = 'organization' THEN
    PERFORM set_config('app.job_purpose', 'purge_rows', true);
    SELECT o.deletion_requested_at INTO org_due FROM app.organizations AS o WHERE o.id = p_subject;
    SELECT coalesce(array_agg(x.id ORDER BY x.id), ARRAY[]::uuid[]) INTO ids
      FROM app.workspaces AS x WHERE x.organization_id = p_subject;
    PERFORM set_config('app.job_purpose', 'purge', true);
    IF org_due IS NULL OR p_now < org_due + interval '30 days' THEN
      RETURN;
    END IF;
    FOREACH ws IN ARRAY ids LOOP
      workspace_id := ws;
      outcome := app.purge_workspace_rows(ws, p_now, false, true);
      RETURN NEXT;
    END LOOP;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The organization after its grace: every workspace first (the ones still waiting are asked for again), then its own
-- rows, its salt and the organization row, and only then the ledger entry.
CREATE FUNCTION app.purge_organization(p_organization uuid, p_now timestamptz)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  requested timestamptz;
  ws uuid;
  waiting boolean := false;
  t text;
  subject bytea;
  ledger_id uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_organization: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  SELECT x.deletion_requested_at INTO requested FROM app.organizations AS x WHERE x.id = p_organization FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'gone';
  END IF;
  IF requested IS NULL OR p_now < requested + interval '30 days' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'not_due';
  END IF;
  FOR ws IN SELECT x.id FROM app.workspaces AS x WHERE x.organization_id = p_organization ORDER BY x.id LOOP
    IF app.purge_workspace_rows(ws, p_now, false, false) NOT IN ('purged', 'gone') THEN waiting := true; END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  IF waiting THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'waiting';
  END IF;
  SELECT e.subject_hmac INTO subject FROM app.erasure_requests AS e
    WHERE e.subject_kind = 'organization' AND e.subject_id = p_organization AND e.state = 'grace'
    ORDER BY e.id DESC LIMIT 1;
  FOR t IN SELECT c.table_name FROM app.tenant_data_catalog AS c
      WHERE c.scope = 'organization' AND c.purged AND c.table_name NOT IN ('workspaces', 'organization_key_salts')
      ORDER BY c.purge_rank, c.table_name LOOP
    EXECUTE format('DELETE FROM app.%I WHERE organization_id = $1', t) USING p_organization;
  END LOOP;
  UPDATE app.erasure_requests AS e SET state = 'purged', ended_at = p_now
    WHERE e.subject_kind = 'organization' AND e.subject_id = p_organization AND e.state = 'grace';
  DELETE FROM app.feature_flag_overrides AS f WHERE f.scope = 'organization' AND f.scope_id = p_organization;
  DELETE FROM app.organization_key_salts AS s WHERE s.organization_id = p_organization;
  DELETE FROM app.organizations AS x WHERE x.id = p_organization;
  INSERT INTO app.erasure_ledger (kind, subject_hmac) VALUES ('organization', coalesce(subject, decode(repeat('00', 32), 'hex')))
    RETURNING id INTO ledger_id;
  INSERT INTO app.outbox (type, payload) VALUES ('erasure.ledger_written', jsonb_build_object('ledger_id', ledger_id));
  PERFORM app.audit_append(NULL, p_organization, 'job', 'purge', 'organization.purged', 'organization',
    p_organization::text, 'purge-' || p_organization::text, NULL, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'purged';
END
$$;

-- What the purge job asks for each run: the workspaces and organizations whose grace has ended. A workspace that
-- belongs to an organization in deletion is left to the organization's own purge.
CREATE FUNCTION app.purge_due(p_now timestamptz, p_limit integer)
RETURNS TABLE (kind text, subject_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_due: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  RETURN QUERY
    (SELECT 'organization'::text, o.id FROM app.organizations AS o
      WHERE o.deletion_requested_at + interval '30 days' <= p_now ORDER BY o.id LIMIT least(greatest(p_limit, 1), 100))
    UNION ALL
    (SELECT 'workspace'::text, w.id FROM app.workspaces AS w
      WHERE w.deletion_requested_at + interval '30 days' <= p_now
        AND NOT EXISTS (SELECT 1 FROM app.organizations AS o
          WHERE o.id = w.organization_id AND o.deletion_requested_at IS NOT NULL)
      ORDER BY w.id LIMIT least(greatest(p_limit, 1), 100));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The ledger row the outbox names, for the job that copies it to its storage object, and the mark that it was.
CREATE FUNCTION app.erasure_ledger_read(p_ledger uuid)
RETURNS TABLE (kind text, subject_hmac bytea, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_ledger_read: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY SELECT l.kind, l.subject_hmac, l.created_at FROM app.erasure_ledger AS l WHERE l.id = p_ledger;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.erasure_ledger_mark_written(p_ledger uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_ledger_mark_written: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  UPDATE app.erasure_ledger AS l SET written_at = clock_timestamp() WHERE l.id = p_ledger AND l.written_at IS NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The rows that have no object a while after they were written: the sweep reports them and writes them again.
CREATE FUNCTION app.erasure_ledger_unwritten(p_before timestamptz, p_limit integer)
RETURNS TABLE (ledger_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_ledger_unwritten: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY SELECT l.id FROM app.erasure_ledger AS l WHERE l.written_at IS NULL AND l.created_at < p_before
    ORDER BY l.created_at LIMIT least(greatest(p_limit, 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A request to apply an erasure wakes the job through the outbox.
CREATE FUNCTION app.erasure_requests_queued(p_limit integer)
RETURNS TABLE (request_id uuid, subject_kind text, subject_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_requests_queued: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY SELECT r.id, r.subject_kind, r.subject_id FROM app.erasure_requests AS r
    WHERE r.state = 'queued' AND r.subject_kind IN ('user', 'portal_contact')
    ORDER BY r.id LIMIT least(greatest(p_limit, 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.purge_due(timestamptz, integer), app.erasure_ledger_read(uuid),
  app.erasure_ledger_mark_written(uuid), app.erasure_ledger_unwritten(timestamptz, integer),
  app.erasure_requests_queued(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_due(timestamptz, integer), app.erasure_ledger_read(uuid),
  app.erasure_ledger_mark_written(uuid), app.erasure_ledger_unwritten(timestamptz, integer),
  app.erasure_requests_queued(integer) TO shoutory_worker;

-- The operator's lists and switches. Each one answers an instance admin only.
CREATE FUNCTION app.instance_admin_enter(fname text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_admin', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN caller;
END
$$;

CREATE FUNCTION app.instance_user_list(p_after uuid, p_limit integer)
RETURNS TABLE (id uuid, name text, email text, created_at timestamptz, last_sign_in_at timestamptz, suspended_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.instance_admin_enter('instance_user_list');
  PERFORM set_config('app.job_purpose', 'instance_admin', true);
  RETURN QUERY SELECT u.id, u.name, u.email, u.created_at, u.last_sign_in_at, u.suspended_at FROM auth."user" AS u
    WHERE p_after IS NULL OR u.id > p_after ORDER BY u.id LIMIT least(greatest(coalesce(p_limit, 50), 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.instance_user_suspend(p_user uuid, p_suspended boolean, p_request_id text, p_ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.instance_admin_enter('instance_user_suspend');
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_admin', true);
  IF p_user = caller THEN RAISE EXCEPTION 'instance_user_suspend: self' USING ERRCODE = 'SH409'; END IF;
  UPDATE auth."user" AS u SET suspended_at = CASE WHEN p_suspended THEN clock_timestamp() END WHERE u.id = p_user;
  IF NOT FOUND THEN RAISE EXCEPTION 'instance_user_suspend: refused' USING ERRCODE = '42501'; END IF;
  IF p_suspended THEN DELETE FROM auth.session AS s WHERE s.user_id = p_user; END IF;
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text,
    CASE WHEN p_suspended THEN 'user.suspended' ELSE 'user.reinstated' END, 'user', p_user::text, p_request_id,
    p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.instance_workspace_list(p_after uuid, p_limit integer)
RETURNS TABLE (workspace_id uuid, organization_id uuid, name text, member_count bigint, post_count bigint,
  deletion_requested_at timestamptz, purge_due_at timestamptz, archived_at timestamptz, held_by_operations boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.instance_admin_enter('instance_workspace_list');
  PERFORM set_config('app.job_purpose', 'instance_admin', true);
  RETURN QUERY SELECT w.id, w.organization_id, w.name,
      (SELECT count(*) FROM app.workspace_members AS m WHERE m.workspace_id = w.id),
      (SELECT count(*) FROM app.posts AS p WHERE p.workspace_id = w.id),
      w.deletion_requested_at, w.deletion_requested_at + interval '30 days', w.archived_at,
      -- Past its grace, and an operation that may have had an effect has not ended: the purge waits for it.
      (w.deletion_requested_at + interval '30 days' < clock_timestamp() AND EXISTS (
        SELECT 1 FROM app.operations AS o WHERE o.workspace_id = w.id AND o.effect <> 'none'
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')))
    FROM app.workspaces AS w WHERE p_after IS NULL OR w.id > p_after ORDER BY w.id
    LIMIT least(greatest(coalesce(p_limit, 50), 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.instance_workspace_restore(p_workspace uuid, p_now timestamptz, p_request_id text, p_ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  caller constant uuid := app.instance_admin_enter('instance_workspace_restore');
BEGIN
  PERFORM app.restore_workspace_rows(p_workspace, caller::text, p_now, p_request_id, p_ip_hmac);
END
$$;

-- Asked by the session hook of the authentication library before a session is made, for every way of signing in.
CREATE FUNCTION app.user_suspended(p_user uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT coalesce((SELECT u.suspended_at IS NOT NULL FROM auth."user" AS u WHERE u.id = p_user), false)
$$;

CREATE FUNCTION app.user_sign_in_note(p_user uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  UPDATE auth."user" AS u SET last_sign_in_at = clock_timestamp() WHERE u.id = p_user
$$;

REVOKE ALL ON FUNCTION app.user_suspended(uuid), app.user_sign_in_note(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.user_suspended(uuid), app.user_sign_in_note(uuid) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.permission_enter_any(text, uuid, uuid, text),
  app.restore_workspace_rows(uuid, text, timestamptz, text, bytea),
  app.purge_workspace_rows(uuid, timestamptz, boolean, boolean), app.instance_admin_enter(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.request_workspace_export(uuid, timestamptz, text, bytea),
  app.request_user_export(timestamptz, text, bytea), app.user_export_read(uuid),
  app.request_erasure(text, uuid, uuid, text, bytea, bytea),
  app.request_workspace_deletion(uuid, text, timestamptz, text, bytea, bytea),
  app.restore_workspace(uuid, timestamptz, text, bytea),
  app.request_organization_deletion(uuid, text, timestamptz, text, bytea, bytea),
  app.restore_organization(uuid, timestamptz, text, bytea), app.organization_deletion_state(uuid),
  app.instance_user_list(uuid, integer), app.instance_user_suspend(uuid, boolean, text, bytea),
  app.instance_workspace_list(uuid, integer), app.instance_workspace_restore(uuid, timestamptz, text, bytea),
  app.workspace_export_claim(uuid, uuid, timestamptz, integer),
  app.workspace_export_page(uuid, uuid, text, text, integer), app.workspace_export_tables(),
  app.workspace_export_end(uuid, integer, boolean, text, bigint, text, timestamptz),
  app.workspace_export_extend(uuid, integer, timestamptz, integer),
  app.workspace_exports_expired(timestamptz, integer), app.workspace_export_remove(uuid),
  app.apply_erasure(uuid, timestamptz), app.purge_workspace(uuid, timestamptz),
  app.purge_organization(uuid, timestamptz), app.purge_probe(text, uuid, timestamptz), app.purge_revoke_begin(uuid),
  app.erase_subject(uuid, timestamptz, uuid), app.replay_candidates(text, integer),
  app.replay_erase_person(text, uuid, uuid, bytea, uuid, timestamptz),
  app.replay_mark_deletion(text, uuid, bytea, timestamptz), app.replay_ledger_record(uuid, text, bytea),
  app.replay_ownerless_workspaces(), app.erasure_ledger_known(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.request_workspace_export(uuid, timestamptz, text, bytea),
  app.request_user_export(timestamptz, text, bytea), app.user_export_read(uuid),
  app.request_erasure(text, uuid, uuid, text, bytea, bytea),
  app.request_workspace_deletion(uuid, text, timestamptz, text, bytea, bytea),
  app.restore_workspace(uuid, timestamptz, text, bytea),
  app.request_organization_deletion(uuid, text, timestamptz, text, bytea, bytea),
  app.restore_organization(uuid, timestamptz, text, bytea), app.organization_deletion_state(uuid),
  app.instance_user_list(uuid, integer), app.instance_user_suspend(uuid, boolean, text, bytea),
  app.instance_workspace_list(uuid, integer), app.instance_workspace_restore(uuid, timestamptz, text, bytea)
  TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.user_export_read(uuid), app.workspace_export_claim(uuid, uuid, timestamptz, integer),
  app.workspace_export_page(uuid, uuid, text, text, integer), app.workspace_export_tables(),
  app.workspace_export_end(uuid, integer, boolean, text, bigint, text, timestamptz),
  app.workspace_export_extend(uuid, integer, timestamptz, integer),
  app.workspace_exports_expired(timestamptz, integer), app.workspace_export_remove(uuid),
  app.apply_erasure(uuid, timestamptz), app.purge_workspace(uuid, timestamptz),
  app.purge_organization(uuid, timestamptz), app.purge_probe(text, uuid, timestamptz), app.purge_revoke_begin(uuid),
  app.replay_candidates(text, integer), app.replay_erase_person(text, uuid, uuid, bytea, uuid, timestamptz),
  app.replay_mark_deletion(text, uuid, bytea, timestamptz), app.replay_ledger_record(uuid, text, bytea),
  app.replay_ownerless_workspaces(), app.erasure_ledger_known(uuid[]) TO shoutory_worker;
GRANT EXECUTE ON FUNCTION app.erasure_ledger_known(uuid[]) TO shoutory_app;

RESET ROLE;
