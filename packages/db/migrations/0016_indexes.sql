-- shoutory:baseline
-- secondary indexes

SET LOCAL check_function_bodies = false;

CREATE INDEX api_key_workspaces_key_idx ON app.api_key_workspaces USING btree (api_key_id);

CREATE INDEX agent_policies_api_key_idx ON app.agent_policies USING btree (api_key_id) WHERE (api_key_id IS NOT NULL);

CREATE INDEX agent_policies_oauth_grant_idx ON app.agent_policies USING btree (oauth_grant_id) WHERE (oauth_grant_id IS NOT NULL);

CREATE INDEX agent_post_units_policy_idx ON app.agent_post_units USING btree (workspace_id, policy_id);

CREATE INDEX approval_requests_agent_policy_idx ON app.approval_requests USING btree (workspace_id, agent_policy_id) WHERE (agent_policy_id IS NOT NULL);

CREATE INDEX agent_people_agent_idx ON app.agent_people USING btree (agent_id);

CREATE INDEX agent_people_user_idx ON app.agent_people USING btree (user_id);

CREATE INDEX api_keys_creator_idx ON app.api_keys USING btree (created_by_actor_ref) WHERE (revoked_at IS NULL);

CREATE INDEX api_keys_active_idx ON app.api_keys USING btree (organization_id) WHERE (revoked_at IS NULL);

CREATE INDEX approval_decisions_step_idx ON app.approval_decisions USING btree (workspace_id, request_id, step_no);

CREATE INDEX approval_grants_request_idx ON app.approval_grants USING btree (workspace_id, request_id);

CREATE INDEX approval_grants_variant_idx ON app.approval_grants USING btree (workspace_id, variant_id);

CREATE INDEX approval_requests_open_idx ON app.approval_requests USING btree (workspace_id, created_at, id) WHERE (state = 'open'::text);

CREATE INDEX approval_requests_unapprovable_idx ON app.approval_requests USING btree (workspace_id, created_at, id) WHERE (state = 'no_eligible_approver'::text);

CREATE INDEX approval_requests_policy_idx ON app.approval_requests USING btree (workspace_id, policy_id);

CREATE INDEX approval_requests_post_idx ON app.approval_requests USING btree (workspace_id, post_id, created_at DESC);

CREATE INDEX approval_step_approvers_member_idx ON app.approval_step_approvers USING btree (workspace_id, user_id);

CREATE INDEX approval_step_portal_contacts_contact_idx ON app.approval_step_portal_contacts USING btree (workspace_id, portal_contact_id);

CREATE INDEX audit_exports_expiry_idx ON app.audit_exports USING btree (expires_at) WHERE (state = 'ready'::text);

CREATE INDEX audit_exports_requested_by_idx ON app.audit_exports USING btree (requested_by);

SET ROLE shoutory_definer;
CREATE INDEX audit_logs_org_rows_idx ON app.audit_logs USING btree (organization_id, at DESC) WHERE (workspace_id IS NULL);

CREATE INDEX audit_logs_resource_idx ON app.audit_logs USING btree (resource_kind, resource_id, at);

CREATE INDEX audit_logs_action_idx ON app.audit_logs USING btree (workspace_id, action, at DESC);

CREATE INDEX audit_logs_actor_idx ON app.audit_logs USING btree (workspace_id, actor_ref, at DESC);

CREATE INDEX audit_logs_workspace_at_idx ON app.audit_logs USING btree (workspace_id, at DESC);

CREATE INDEX audit_logs_workspace_id_idx ON app.audit_logs USING btree (workspace_id, id);

CREATE INDEX api_request_log_workspace_idx ON app.api_request_log USING btree (workspace_id, at DESC, id DESC);

CREATE INDEX api_request_log_principal_idx ON app.api_request_log USING btree (workspace_id, principal_id, at DESC, id DESC);

RESET ROLE;
CREATE INDEX bot_claims_workspace_idx ON app.bot_claims USING btree (workspace_id);

CREATE INDEX channel_credentials_access_expiry_idx ON app.channel_credentials USING btree (access_expires_at) WHERE (state = 'active'::text);

CREATE INDEX channel_credentials_bot_digest_idx ON app.channel_credentials USING btree (bot_digest) WHERE (bot_digest IS NOT NULL);

CREATE INDEX channel_credentials_unrefreshable_idx ON app.channel_credentials USING btree (workspace_id, access_expires_at) WHERE ((kind = 'channel_token'::text) AND (state = 'active'::text) AND (refresh_token_digest IS NULL));

CREATE INDEX channels_checked_idx ON app.channels USING btree (health_checked_at NULLS FIRST, id) WHERE (connection_state = 'connected'::text);

CREATE INDEX channels_at_risk_idx ON app.channels USING btree (health_checked_at, id) WHERE health_refused;

CREATE INDEX channels_lost_idx ON app.channels USING btree (reconnect_deadline) WHERE ((connection_state <> 'connected'::text) AND (reconnect_deadline IS NOT NULL));

CREATE INDEX channels_reconnect_idx ON app.channels USING btree (workspace_id, reconnect_deadline, id) WHERE (connection_state = ANY (ARRAY['needs_reconnect'::text, 'disconnected'::text, 'revoked_by_provider'::text]));

CREATE INDEX client_review_items_post_idx ON app.client_review_items USING btree (workspace_id, post_id, version_id);

CREATE INDEX content_comments_post_idx ON app.content_comments USING btree (workspace_id, post_id, created_at, id);

CREATE INDEX data_export_jobs_expiry_idx ON app.data_export_jobs USING btree (expires_at);

CREATE INDEX data_export_jobs_requested_by_idx ON app.data_export_jobs USING btree (requested_by);

CREATE INDEX data_export_jobs_user_idx ON app.data_export_jobs USING btree (user_id) WHERE (user_id IS NOT NULL);

CREATE INDEX data_export_jobs_workspace_idx ON app.data_export_jobs USING btree (workspace_id, created_at) WHERE (workspace_id IS NOT NULL);

CREATE INDEX email_outbox_claim_idx ON app.email_outbox USING btree (priority, next_attempt_at) WHERE (state = 'pending'::text);

CREATE INDEX email_outbox_pending_idx ON app.email_outbox USING btree (next_attempt_at) WHERE (state = 'pending'::text);

CREATE INDEX email_outbox_sealed_key_idx ON app.email_outbox USING btree (link_key_id) WHERE (link_ciphertext IS NOT NULL);

CREATE INDEX email_outbox_sending_idx ON app.email_outbox USING btree (claimed_until) WHERE (state = 'sending'::text);

CREATE INDEX email_outbox_workspace_idx ON app.email_outbox USING btree (workspace_id) WHERE (workspace_id IS NOT NULL);

CREATE INDEX erasure_ledger_unwritten_idx ON app.erasure_ledger USING btree (created_at) WHERE (written_at IS NULL);

CREATE INDEX erasure_requests_open_idx ON app.erasure_requests USING btree (subject_kind, subject_id) WHERE (state = ANY (ARRAY['queued'::text, 'grace'::text]));

CREATE INDEX erasure_requests_workspace_idx ON app.erasure_requests USING btree (workspace_id) WHERE (workspace_id IS NOT NULL);

CREATE INDEX evergreen_items_pool_idx ON app.evergreen_items USING btree (workspace_id, pool_id, last_used_at);

CREATE INDEX idea_posts_post_idx ON app.idea_posts USING btree (workspace_id, post_id);

CREATE INDEX ideas_list_idx ON app.ideas USING btree (workspace_id, created_at DESC, id DESC);

CREATE INDEX idempotency_keys_expiry_idx ON app.idempotency_keys USING btree (expires_at);

CREATE INDEX import_jobs_updated_idx ON app.import_jobs USING btree (updated_at);

CREATE INDEX import_media_media_idx ON app.import_media USING btree (workspace_id, media_id);

CREATE INDEX invitations_token_hash_idx ON app.invitations USING btree (token_hash);

CREATE INDEX invitations_open_email_idx ON app.invitations USING btree (email) WHERE ((accepted_at IS NULL) AND (revoked_at IS NULL));

CREATE INDEX ledger_transitions_move_idx ON app.ledger_transitions USING btree (from_state, to_state, actor);

CREATE INDEX media_assets_deleted_idx ON app.media_assets USING btree (deleted_at) WHERE ((state = 'deleted'::text) AND (object_removed_at IS NULL));

CREATE INDEX media_assets_pending_idx ON app.media_assets USING btree (state, created_at) WHERE (state = 'pending_upload'::text);

CREATE INDEX media_assets_rejected_idx ON app.media_assets USING btree (created_at) WHERE (state = 'rejected'::text);

CREATE INDEX media_assets_working_idx ON app.media_assets USING btree (state) WHERE (state = ANY (ARRAY['uploaded'::text, 'scanning'::text, 'processing'::text]));

CREATE INDEX media_assets_tags_idx ON app.media_assets USING gin (tags);

CREATE INDEX media_uploads_asset_idx ON app.media_uploads USING btree (workspace_id, media_id);

CREATE INDEX media_uploads_open_idx ON app.media_uploads USING btree (expires_at) WHERE (completed_at IS NULL);

CREATE INDEX mention_cache_handle_idx ON app.mention_cache USING btree (workspace_id, channel_id, lower(handle) text_pattern_ops);

CREATE INDEX notification_deliveries_claim_idx ON app.notification_deliveries USING btree (target_id, next_attempt_at) WHERE (state = ANY (ARRAY['pending'::text, 'sending'::text]));

CREATE INDEX notification_targets_workspace_idx ON app.notification_targets USING btree (workspace_id);

-- Who has a digest turned on, and the digests whose mail is still out.
CREATE INDEX notification_preferences_digest_idx ON app.notification_preferences USING btree (workspace_id, member_id) WHERE ((channel = 'digest'::text) AND enabled AND (event_type <> 'digest_schedule'::text));

CREATE INDEX digest_runs_queued_idx ON app.digest_runs USING btree (email_outbox_id) WHERE ((state = 'queued'::text) AND (email_outbox_id IS NOT NULL));

CREATE INDEX notifications_item_idx ON app.notifications USING btree (workspace_id, user_id, kind, subject_id, created_at DESC, id DESC);

CREATE INDEX notifications_live_idx ON app.notifications USING btree (xid, id) WHERE (xid IS NOT NULL);

CREATE INDEX notifications_replay_idx ON app.notifications USING btree (user_id, xid, id) WHERE (xid IS NOT NULL);

CREATE INDEX notifications_user_idx ON app.notifications USING btree (user_id, created_at DESC);

CREATE INDEX oauth_flows_channel_idx ON app.oauth_flows USING btree (workspace_id, channel_id);

CREATE INDEX oauth_flows_state_hash_idx ON app.oauth_flows USING btree (state_hash);

CREATE INDEX oauth_flows_user_idx ON app.oauth_flows USING btree (user_id);

CREATE INDEX operation_evidence_operation_idx ON app.operation_evidence USING btree (workspace_id, operation_id, observed_at);

CREATE INDEX operation_media_asset_idx ON app.operation_media USING btree (workspace_id, media_id);

CREATE INDEX operation_media_derivative_idx ON app.operation_media USING btree (workspace_id, derivative_id) WHERE (derivative_id IS NOT NULL);

CREATE INDEX operation_resolutions_absence_idx ON app.operation_resolutions USING btree (workspace_id, absence_evidence_id) WHERE (absence_evidence_id IS NOT NULL);

CREATE INDEX operation_resolutions_operation_idx ON app.operation_resolutions USING btree (workspace_id, operation_id);

CREATE INDEX operations_channel_idx ON app.operations USING btree (workspace_id, channel_id, created_at DESC, id DESC);

CREATE INDEX operations_cancelled_idx ON app.operations USING btree (workspace_id, channel_id, settled_at) WHERE ((state = 'cancelled'::text) AND (last_actor = 'S'::text));

CREATE INDEX operations_check_idx ON app.operations USING btree (queue, next_check_at) WHERE (state = ANY (ARRAY['processing'::text, 'provider_accepted'::text, 'unknown_external_state'::text]));

CREATE INDEX operations_claim_order_idx ON app.operations USING btree (queue, priority DESC, next_attempt_at, due_at, id) WHERE (state = 'pending'::text);

CREATE INDEX operations_depends_on_idx ON app.operations USING btree (workspace_id, depends_on_operation_id) WHERE (depends_on_operation_id IS NOT NULL);

CREATE INDEX operations_escalation_idx ON app.operations USING btree (next_escalation_at) WHERE (state = ANY (ARRAY['needs_human'::text, 'unverified'::text]));

CREATE INDEX operations_frozen_version_idx ON app.operations USING btree (workspace_id, frozen_version_id) WHERE (frozen_version_id IS NOT NULL);

CREATE INDEX operations_line_idx ON app.operations USING btree (workspace_id, channel_id, due_at, id) WHERE ((state = ANY (ARRAY['pending'::text, 'claimed'::text])) AND (kind = 'publish'::text));

CREATE INDEX operations_lease_idx ON app.operations USING btree (lease_expires_at) WHERE (lease_owner IS NOT NULL);

CREATE INDEX operations_settled_idx ON app.operations USING btree (settled_at) WHERE (kind = 'publish'::text);

CREATE INDEX operations_provider_settled_idx ON app.operations USING btree (provider_id, settled_at) WHERE (kind = 'publish'::text);

CREATE INDEX operations_published_delete_idx ON app.operations USING btree (id) WHERE ((kind = 'delete'::text) AND (state = 'published'::text) AND (part_index > 0));

CREATE INDEX operations_variant_idx ON app.operations USING btree (workspace_id, variant_id);

-- The last condition keeps it away from a lookup by target: before the table is analyzed, such a lookup took this
-- index and read every operation of the workspace each time.
CREATE INDEX operations_workspace_settled_idx ON app.operations USING btree (workspace_id, settled_at) WHERE ((kind = 'publish'::text) AND (settled_at IS NOT NULL));
-- Removing an operation asks whether another one names it: without these, each removed row reads all of them.
CREATE INDEX operations_superseded_by_idx ON app.operations USING btree (workspace_id, superseded_by_operation_id) WHERE (superseded_by_operation_id IS NOT NULL);
CREATE INDEX operations_supersedes_idx ON app.operations USING btree (workspace_id, supersedes_operation_id) WHERE (supersedes_operation_id IS NOT NULL);

CREATE INDEX organization_branding_logo_idx ON app.organization_branding USING btree (logo_workspace_id, logo_media_id) WHERE (logo_media_id IS NOT NULL);

CREATE INDEX organization_invitations_token_hash_idx ON app.organization_invitations USING btree (token_hash);

CREATE INDEX organization_invitations_open_email_idx ON app.organization_invitations USING btree (email) WHERE ((accepted_at IS NULL) AND (revoked_at IS NULL));

CREATE INDEX organization_members_user_idx ON app.organization_members USING btree (user_id);

SET ROLE shoutory_definer;
CREATE INDEX outbox_replay_idx ON app.outbox USING btree (workspace_id, xid, id);

CREATE INDEX outbox_waiting_idx ON app.outbox USING btree (type, xid, id) WHERE ((dispatched_at IS NULL) AND (dead_at IS NULL));

CREATE INDEX outbox_live_idx ON app.outbox USING btree (xid, id);

RESET ROLE;
CREATE INDEX portal_contact_identities_contact_idx ON app.portal_contact_identities USING btree (workspace_id, portal_contact_id);

CREATE INDEX portal_decision_ips_created_idx ON app.portal_decision_ips USING btree (created_at);

CREATE INDEX post_labels_label_idx ON app.post_labels USING btree (workspace_id, label_id);

CREATE INDEX post_media_asset_idx ON app.post_media USING btree (workspace_id, media_id);

CREATE INDEX post_variants_admission_idx ON app.post_variants USING btree (due_at, id) WHERE (schedule_state = 'scheduled'::text);

CREATE INDEX post_variants_calendar_idx ON app.post_variants USING btree (workspace_id, due_at);

CREATE INDEX post_variants_channel_idx ON app.post_variants USING btree (channel_id, schedule_state);

CREATE INDEX post_variants_in_progress_idx ON app.post_variants USING btree (id) WHERE (schedule_state = 'in_progress'::text);

CREATE INDEX post_variants_published_idx ON app.post_variants USING btree (workspace_id, published_at DESC) WHERE (published_at IS NOT NULL);

CREATE INDEX post_variants_notice_idx ON app.post_variants USING btree ((COALESCE(notice_next_at, published_at)), id) WHERE ((schedule_state = 'settled'::text) AND (published_at IS NOT NULL) AND (notice_next_at IS DISTINCT FROM 'infinity'::timestamp with time zone));

CREATE INDEX post_variants_waiting_idx ON app.post_variants USING btree (due_at) WHERE (schedule_state = 'needs_approval'::text);

CREATE INDEX post_variants_restore_held_idx ON app.post_variants USING btree (workspace_id, post_id) WHERE (restore_held_at IS NOT NULL);

CREATE INDEX post_variants_scheduled_idx ON app.post_variants USING btree (workspace_id, due_at) WHERE (schedule_state = 'scheduled'::text);

CREATE INDEX posts_attention_idx ON app.posts USING btree (workspace_id, status) WHERE ((deleted_at IS NULL) AND (status = ANY (ARRAY['needs_attention'::text, 'partially_published'::text, 'failed'::text, 'missed'::text])));

CREATE INDEX posts_campaign_idx ON app.posts USING btree (workspace_id, campaign_id) WHERE (campaign_id IS NOT NULL);

CREATE INDEX posts_evergreen_item_idx ON app.posts USING btree (workspace_id, evergreen_item_id) WHERE (evergreen_item_id IS NOT NULL);

CREATE INDEX posts_list_idx ON app.posts USING btree (workspace_id, updated_at DESC, id DESC);

CREATE INDEX posts_published_idx ON app.posts USING btree (workspace_id, published_at DESC) WHERE (published_at IS NOT NULL);

CREATE INDEX posts_queue_idx ON app.posts USING btree (workspace_id, queue_id) WHERE (queue_id IS NOT NULL);

CREATE INDEX posts_status_idx ON app.posts USING btree (workspace_id, status, updated_at DESC);

CREATE INDEX provider_quota_ledger_operation_idx ON app.provider_quota_ledger USING btree (operation_id);

CREATE INDEX provider_quota_ledger_window_idx ON app.provider_quota_ledger USING btree (provider_id, provider_account_id, quota_key, at) WHERE (state <> 'refunded'::text);

CREATE INDEX queue_channels_channel_idx ON app.queue_channels USING btree (workspace_id, channel_id);

CREATE INDEX queue_slot_claims_post_idx ON app.queue_slot_claims USING btree (workspace_id, post_id);

CREATE INDEX recurrence_rules_template_idx ON app.recurrence_rules USING btree (workspace_id, template_post_id);

CREATE INDEX recurrence_rules_due_idx ON app.recurrence_rules USING btree (next_due) WHERE active;

CREATE INDEX rss_feed_channels_channel_idx ON app.rss_feed_channels USING btree (workspace_id, channel_id);

CREATE INDEX rss_feeds_due_idx ON app.rss_feeds USING btree (next_fetch_at) WHERE active;

CREATE INDEX rss_feeds_failing_idx ON app.rss_feeds USING btree (updated_at, id) WHERE ((active AND (failures >= 5)) OR ((NOT active) AND (pause_reason = ANY (ARRAY['author_unavailable'::text, 'channels_unavailable'::text]))));

CREATE INDEX rss_items_seen_idx ON app.rss_items USING btree (last_seen_at);

CREATE INDEX session_step_ups_session_idx ON app.session_step_ups USING btree (session_id, at DESC);

CREATE INDEX session_step_ups_user_idx ON app.session_step_ups USING btree (user_id);

CREATE INDEX share_links_kind_idx ON app.share_links USING btree (workspace_id, kind);

CREATE INDEX short_links_post_idx ON app.short_links USING btree (workspace_id, post_id);

CREATE INDEX sso_identity_user_idx ON app.sso_identity USING btree (user_id);

CREATE INDEX sso_session_tokens_due_idx ON app.sso_session_tokens USING btree (last_checked_at NULLS FIRST) WHERE (secret_ciphertext IS NOT NULL);

CREATE INDEX sso_session_tokens_organization_idx ON app.sso_session_tokens USING btree (organization_id);

CREATE INDEX user_profiles_last_workspace_idx ON app.user_profiles USING btree (last_workspace_id);

CREATE INDEX workspace_members_user_idx ON app.workspace_members USING btree (user_id);

CREATE INDEX account_user_id_idx ON auth.account USING btree (user_id);

CREATE INDEX device_code_user_idx ON auth.device_code USING btree (user_id);

CREATE INDEX device_code_expires_idx ON auth.device_code USING btree (expires_at);

CREATE INDEX oauth_access_token_owner_idx ON auth.oauth_access_token USING btree (client_id, user_id);

CREATE INDEX oauth_access_token_refresh_idx ON auth.oauth_access_token USING btree (refresh_id);

CREATE INDEX oauth_access_token_expires_idx ON auth.oauth_access_token USING btree (expires_at);

CREATE INDEX oauth_client_resource_resource_idx ON auth.oauth_client_resource USING btree (resource_id);

CREATE INDEX oauth_client_user_idx ON auth.oauth_client USING btree (user_id);

CREATE INDEX oauth_consent_user_idx ON auth.oauth_consent USING btree (user_id);

CREATE INDEX oauth_refresh_token_owner_idx ON auth.oauth_refresh_token USING btree (client_id, user_id);

CREATE INDEX oauth_refresh_token_expires_idx ON auth.oauth_refresh_token USING btree (expires_at);

CREATE INDEX session_user_id_idx ON auth.session USING btree (user_id);

CREATE INDEX two_factor_user_id_idx ON auth.two_factor USING btree (user_id);

CREATE INDEX verification_identifier_idx ON auth.verification USING btree (identifier);

-- One index for each retention class's scan filter. A partial one leaves out the rows the class always keeps, which
-- would otherwise pile up in front of the ones it removes.
CREATE INDEX admin_links_expires_idx ON app.admin_links USING btree (expires_at);
CREATE INDEX agent_budget_counters_day_idx ON app.agent_budget_counters USING btree (day);
CREATE INDEX api_keys_ended_idx ON app.api_keys USING btree (LEAST(revoked_at, expires_at));
CREATE INDEX connect_challenges_expires_idx ON app.connect_challenges USING btree (expires_at);
CREATE INDEX digest_runs_created_idx ON app.digest_runs USING btree (created_at);
CREATE INDEX email_outbox_done_idx ON app.email_outbox USING btree (created_at) WHERE (state = ANY (ARRAY['sent'::text, 'failed'::text]));
CREATE INDEX invitations_ended_idx ON app.invitations USING btree (LEAST(accepted_at, revoked_at, expires_at));
CREATE INDEX media_upload_links_expires_idx ON app.media_upload_links USING btree (expires_at);
CREATE INDEX media_uploads_ended_idx ON app.media_uploads USING btree (GREATEST(completed_at, expires_at));
CREATE INDEX mention_cache_fetched_idx ON app.mention_cache USING btree (fetched_at);
CREATE INDEX notification_deliveries_created_idx ON app.notification_deliveries USING btree (created_at);
CREATE INDEX notifications_created_idx ON app.notifications USING btree (created_at);
CREATE INDEX oauth_flows_expires_idx ON app.oauth_flows USING btree (expires_at);
CREATE INDEX oauth_workspace_grants_revoked_idx ON app.oauth_workspace_grants USING btree (revoked_at) WHERE (revoked_at IS NOT NULL);
CREATE INDEX operation_attempts_started_idx ON app.operation_attempts USING btree (started_at);
CREATE INDEX organization_invitations_ended_idx ON app.organization_invitations USING btree (LEAST(accepted_at, revoked_at, expires_at));
CREATE INDEX post_undo_expires_idx ON app.post_undo USING btree (expires_at);
CREATE INDEX post_versions_autosave_created_idx ON app.post_versions USING btree (created_at) WHERE (kind = 'autosave'::text);
CREATE INDEX posts_discarded_idx ON app.posts USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX provider_instance_apps_created_idx ON app.provider_instance_apps USING btree (created_at);
CREATE INDEX provider_quota_ledger_at_idx ON app.provider_quota_ledger USING btree (at);
CREATE INDEX session_step_ups_at_idx ON app.session_step_ups USING btree (at);
CREATE INDEX share_links_expires_idx ON app.share_links USING btree (expires_at);
CREATE INDEX usage_reservations_created_idx ON app.usage_reservations USING btree (created_at);
CREATE INDEX worker_heartbeats_seen_idx ON app.worker_heartbeats USING btree (seen_at);
CREATE INDEX copy_minutes_minute_idx ON app.copy_minutes USING btree (minute);
CREATE INDEX oauth_client_registered_idx ON auth.oauth_client USING btree (created_at) WHERE (registration_kind = ANY (ARRAY['cimd'::text, 'dcr'::text]));
CREATE INDEX session_expires_idx ON auth.session USING btree (expires_at);
CREATE INDEX user_unverified_idx ON auth."user" USING btree (created_at) WHERE (NOT email_verified);
CREATE INDEX verification_expires_idx ON auth.verification USING btree (expires_at);

-- A workspace's removal empties each of these by its workspace.
CREATE INDEX audit_exports_workspace_idx ON app.audit_exports USING btree (workspace_id);
CREATE INDEX channel_credentials_channel_idx ON app.channel_credentials USING btree (workspace_id, channel_id);
CREATE INDEX connect_challenges_workspace_idx ON app.connect_challenges USING btree (workspace_id);
CREATE INDEX media_upload_links_media_idx ON app.media_upload_links USING btree (workspace_id, media_id);
CREATE INDEX notification_deliveries_target_idx ON app.notification_deliveries USING btree (workspace_id, target_id);
CREATE INDEX provider_quota_ledger_workspace_idx ON app.provider_quota_ledger USING btree (workspace_id);
