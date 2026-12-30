# Data categories

This page lists the kinds of data Shoutory keeps, and which kind each database table holds. A privacy policy for a
Shoutory instance can be written from it. A test in `packages/db` compares the table below with the migrated database:
it fails when a table has no row here, when a row names a table that does not exist, when a table is listed twice, or
when a row names a category that is not in the list.

## Categories

- `account`: who a person is to the instance: email address, password hash, sessions, two-factor secrets and
  recovery codes, profile settings, and the mail sent to them.
- `tenancy`: organizations, workspaces, members, roles and invitations.
- `content`: posts, their versions and variants, media files, and the publishing work done for them.
- `channel-credentials`: the access tokens of connected social accounts, always encrypted (AES-256-GCM envelope).
- `platform-data`: what is read back from a social network: the connected account's name, handle and picture, and the
  links and ids of published posts.
- `audit`: the audit log, who did what and when, and the notes people write when they resolve a stuck post.
- `ip-address`: IP addresses and the other keys that rate limits count by (an email address, an account), kept only
  as a keyed HMAC, never in clear. Sessions and the audit log also hold a client IP this way.
- `portal-contacts`: the email and display name of an outside reviewer, and the name and email a reviewer types when
  deciding.
- `ai-keys`: a workspace's or an organization's own AI provider key, always sealed, with its label and last four
  characters.
- `secrets`: the client secrets of the provider apps the instance registers, always sealed.
- `none`: no personal data: settings, counters, queues and bookkeeping.

The request log of the public API (`app.api_request_log` and `app.api_request_log_instance`) holds ids and no
content: the route template, method, status, duration, request id, and the user and workspace ids. Its rows are not
removed when a workspace or a user is erased; they stay until their retention ends, 30 days after they were written.

The delivery log of webhooks (`app.webhook_deliveries`) keeps up to 2 KiB of what the customer's own server answered,
for 30 days, with credential patterns removed.

The AI writing assistant keeps each answer (`app.ai_generations`), how the answer ended and whether the person used
it, for 30 days. It does not keep the text that was sent, only a digest that tells a repeated request from another.

## Tables

| table | category |
|---|---|
| `auth.user` | `account` |
| `auth.account` | `account` |
| `auth.session` | `account` |
| `auth.two_factor` | `account` |
| `auth.verification` | `account` |
| `auth.oauth_client` | `account` |
| `auth.oauth_resource` | `none` |
| `auth.oauth_client_resource` | `none` |
| `auth.oauth_access_token` | `account` |
| `auth.oauth_refresh_token` | `account` |
| `auth.oauth_consent` | `account` |
| `auth.device_code` | `account` |
| `app.user_profiles` | `account` |
| `app.session_step_ups` | `account` |
| `app.instance_admins` | `account` |
| `app.admin_links` | `account` |
| `app.email_outbox` | `account` |
| `app.notifications` | `tenancy` |
| `app.email_suppressions` | `account` |
| `app.organizations` | `tenancy` |
| `app.workspaces` | `tenancy` |
| `app.organization_members` | `tenancy` |
| `app.workspace_members` | `tenancy` |
| `app.roles` | `tenancy` |
| `app.invitations` | `tenancy` |
| `app.posts` | `content` |
| `app.post_versions` | `content` |
| `app.post_variants` | `content` |
| `app.post_media` | `content` |
| `app.queues` | `none` |
| `app.queue_channels` | `none` |
| `app.queue_slots` | `none` |
| `app.queue_slot_claims` | `none` |
| `app.post_undo` | `none` |
| `app.recurrence_rules` | `none` |
| `app.labels` | `none` |
| `app.campaigns` | `none` |
| `app.post_labels` | `none` |
| `app.import_jobs` | `content` |
| `app.import_rows` | `content` |
| `app.import_media` | `none` |
| `app.rss_feeds` | `content` |
| `app.rss_feed_channels` | `none` |
| `app.rss_items` | `content` |
| `app.evergreen_pools` | `none` |
| `app.evergreen_items` | `none` |
| `app.approval_policies` | `none` |
| `app.approval_policy_steps` | `none` |
| `app.approval_step_approvers` | `tenancy` |
| `app.approval_requests` | `none` |
| `app.approval_decisions` | `content` |
| `app.approval_grants` | `none` |
| `app.portal_contacts` | `portal-contacts` |
| `app.portal_contact_identities` | `portal-contacts` |
| `app.portal_grants` | `none` |
| `app.approval_step_portal_contacts` | `portal-contacts` |
| `app.client_review_items` | `none` |
| `app.portal_decision_ips` | `ip-address` |
| `app.share_links` | `none` |
| `app.share_link_items` | `none` |
| `app.share_link_connect` | `none` |
| `app.share_link_devices` | `none` |
| `app.content_comments` | `content` |
| `app.snippets` | `content` |
| `app.hashtag_groups` | `content` |
| `app.templates` | `content` |
| `app.ideas` | `content` |
| `app.idea_posts` | `none` |
| `app.mention_cache` | `platform-data` |
| `app.utm_presets` | `none` |
| `app.link_shortener_configs` | `channel-credentials` |
| `app.short_links` | `content` |
| `app.notification_kind_groups` | `none` |
| `app.permission_codes` | `none` |
| `app.organization_invitations` | `tenancy` |
| `app.organization_key_salts` | `none` |
| `app.organization_branding` | `tenancy` |
| `app.workspace_branding` | `tenancy` |
| `app.workspace_notes` | `content` |
| `app.brand_kits` | `content` |
| `app.organization_sso_domains` | `tenancy` |
| `app.sso_group_mappings` | `tenancy` |
| `app.sso_identity` | `account` |
| `app.sso_providers` | `secrets` |
| `app.sso_session_tokens` | `secrets` |
| `app.notification_preferences` | `tenancy` |
| `app.digest_runs` | `tenancy` |
| `app.notification_targets` | `channel-credentials` |
| `app.notification_deliveries` | `none` |
| `app.webhook_endpoints` | `secrets` |
| `app.webhook_endpoint_sequences` | `none` |
| `app.webhook_event_types` | `none` |
| `app.webhook_deliveries` | `account` |
| `app.media_assets` | `content` |
| `app.media_derivatives` | `content` |
| `app.media_uploads` | `content` |
| `app.media_upload_links` | `content` |
| `app.operations` | `content` |
| `app.operation_attempts` | `content` |
| `app.operation_media` | `content` |
| `app.idempotency_keys` | `content` |
| `app.channel_credentials` | `channel-credentials` |
| `app.oauth_flows` | `channel-credentials` |
| `app.oauth_workspace_grants` | `account` |
| `app.channels` | `platform-data` |
| `app.operation_evidence` | `platform-data` |
| `app.audit_logs` | `audit` |
| `app.api_keys` | `account` |
| `app.api_key_workspaces` | `none` |
| `app.ai_credentials` | `ai-keys` |
| `app.ai_credential_workspaces` | `none` |
| `app.ai_host_allowlist` | `tenancy` |
| `app.ai_model_profiles` | `none` |
| `app.workspace_ai_settings` | `none` |
| `app.ai_workspace_counters` | `none` |
| `app.ai_calls` | `account` |
| `app.ai_generations` | `content` |
| `app.ai_key_notices` | `none` |
| `app.agent_policies` | `none` |
| `app.agent_budget_counters` | `none` |
| `app.agent_post_units` | `none` |
| `app.agent_people` | `account` |
| `app.api_request_log` | `account` |
| `app.api_request_log_instance` | `account` |
| `app.audit_heads` | `audit` |
| `app.audit_exports` | `audit` |
| `app.audit_access_actions` | `none` |
| `app.data_export_jobs` | `none` |
| `app.erasure_requests` | `none` |
| `app.erasure_ledger` | `none` |
| `app.tenant_data_catalog` | `none` |
| `app.operation_resolutions` | `audit` |
| `app.provider_apps` | `secrets` |
| `app.provider_instance_apps` | `secrets` |
| `app.channel_capability_snapshots` | `none` |
| `app.connect_challenges` | `secrets` |
| `app.bot_claims` | `none` |
| `app.copy_minutes` | `none` |
| `app.status_causes` | `none` |
| `app.removed_totals` | `none` |
| `app.feature_flags` | `none` |
| `app.feature_flag_overrides` | `none` |
| `app.definer_purposes` | `none` |
| `app.instance_settings` | `none` |
| `app.ledger_transitions` | `none` |
| `app.outbox` | `none` |
| `app.provider_quota_ledger` | `platform-data` |
| `app.rate_buckets` | `ip-address` |
| `app.restore_state` | `none` |
| `app.retention_classes` | `none` |
| `app.schema_migrations` | `none` |
| `app.sync_cursors` | `none` |
| `app.usage_reservations` | `none` |
| `app.worker_heartbeats` | `none` |
| `app.workspace_key_salts` | `none` |
| `app.zone_rule_state` | `none` |
