-- shoutory:baseline
-- the rows every database starts with, and the first partitions

SET LOCAL check_function_bodies = false;

ALTER TABLE ONLY app.ledger_transitions NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (1, 'none', 'pending', 'S', 'admit_free_slot', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (2, 'none', 'missed', 'S', 'late_at_admission', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (3, 'none', 'blocked_reconnect', 'S', 'channel_unavailable', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (3, 'none', 'paused', 'S', 'channel_unavailable', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (4, 'pending', 'claimed', 'W', 'due_in_window', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (5, 'pending', 'missed', 'S', 'late_effect_none', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (5, 'retry_wait', 'missed', 'S', 'late_effect_none', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (5, 'paused', 'missed', 'S', 'late_effect_none', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (6, 'pending', 'paused', 'S', 'pause_reason', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (6, 'pending', 'paused', 'W', 'pause_reason', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (6, 'retry_wait', 'paused', 'S', 'pause_reason', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (6, 'retry_wait', 'paused', 'W', 'pause_reason', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (7, 'pending', 'blocked_reconnect', 'S', 'channel_left', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (7, 'retry_wait', 'blocked_reconnect', 'S', 'channel_left', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (7, 'paused', 'blocked_reconnect', 'S', 'channel_left', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (8, 'pending', 'cancelled', 'U', 'cancel_effect_none', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (8, 'claimed', 'cancelled', 'U', 'cancel_effect_none', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (8, 'processing', 'cancelled', 'U', 'cancel_effect_none', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (8, 'retry_wait', 'cancelled', 'U', 'cancel_effect_none', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (8, 'paused', 'cancelled', 'U', 'cancel_effect_none', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (8, 'blocked_reconnect', 'cancelled', 'U', 'cancel_effect_none', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (9, 'claimed', 'dispatching', 'W', 'prepare_done', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (10, 'claimed', 'pending', 'X', 'lease_expired_or_drain', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (10, 'claimed', 'pending', 'W', 'lease_expired_or_drain', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (11, 'claimed', 'processing', 'W', 'provider_preparing', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (12, 'claimed', 'retry_wait', 'W', 'prepare_failure', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (12, 'claimed', 'paused', 'W', 'prepare_failure', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (12, 'claimed', 'failed', 'W', 'prepare_failure', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'claimed', 'blocked_reconnect', 'W', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'claimed', 'blocked_reconnect', 'P', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'claimed', 'blocked_reconnect', 'R', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'processing', 'blocked_reconnect', 'W', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'processing', 'blocked_reconnect', 'P', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'processing', 'blocked_reconnect', 'R', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'provider_accepted', 'blocked_reconnect', 'W', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'provider_accepted', 'blocked_reconnect', 'P', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'provider_accepted', 'blocked_reconnect', 'R', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'unknown_external_state', 'blocked_reconnect', 'W', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'unknown_external_state', 'blocked_reconnect', 'P', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'unknown_external_state', 'blocked_reconnect', 'R', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'reconciling', 'blocked_reconnect', 'W', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'reconciling', 'blocked_reconnect', 'P', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (13, 'reconciling', 'blocked_reconnect', 'R', 'revocation_confirmed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (14, 'processing', 'dispatching', 'P', 'media_ready', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (15, 'processing', 'retry_wait', 'P', 'processing_failed_retryable', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (15, 'processing', 'retry_wait', 'X', 'processing_failed_retryable', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (16, 'processing', 'failed', 'P', 'processing_rejected', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (16, 'processing', 'failed', 'S', 'processing_rejected', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (17, 'dispatching', 'published', 'W', 'receipt', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (18, 'dispatching', 'provider_accepted', 'W', 'async_accept', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (19, 'dispatching', 'retry_wait', 'W', 'no_effect_retry', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (20, 'dispatching', 'failed', 'W', 'no_effect_permanent', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (21, 'dispatching', 'paused', 'W', 'no_effect_cooldown', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (22, 'dispatching', 'unknown_external_state', 'W', 'outcome_unknown', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (22, 'dispatching', 'unknown_external_state', 'X', 'outcome_unknown', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (23, 'provider_accepted', 'published', 'P', 'poll_or_webhook', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (23, 'provider_accepted', 'published', 'E', 'poll_or_webhook', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (24, 'provider_accepted', 'failed', 'P', 'terminal_failure_absent', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (25, 'provider_accepted', 'unknown_external_state', 'P', 'poll_deadline_passed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (26, 'retry_wait', 'pending', 'S', 'retry_due', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (27, 'retry_wait', 'failed', 'S', 'attempts_exhausted', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (28, 'paused', 'pending', 'S', 'reason_cleared', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (29, 'blocked_reconnect', 'pending', 'S', 'reconnected_in_window', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (30, 'blocked_reconnect', 'needs_human', 'S', 'reconnected_late', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (31, 'blocked_reconnect', 'unknown_external_state', 'S', 'reconnected_effect_kept', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (31, 'blocked_reconnect', 'provider_accepted', 'S', 'reconnected_effect_kept', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (32, 'blocked_reconnect', 'cancelled', 'S', 'reconnect_deadline_passed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (33, 'unknown_external_state', 'reconciling', 'R', 'claim_reconcile', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (34, 'unknown_external_state', 'needs_human', 'R', 'class_e_human', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (35, 'reconciling', 'published', 'R', 'read_back_found', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (36, 'reconciling', 'retry_wait', 'R', 'absence_proven', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (37, 'reconciling', 'unknown_external_state', 'R', 'inconclusive_or_lease_expired', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (37, 'reconciling', 'unknown_external_state', 'X', 'inconclusive_or_lease_expired', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (38, 'reconciling', 'needs_human', 'R', 'ambiguous_or_unprovable', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (39, 'reconciling', 'unverified', 'R', 'unverified_horizon', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (39, 'reconciling', 'unverified', 'S', 'unverified_horizon', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (39, 'unknown_external_state', 'unverified', 'R', 'unverified_horizon', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (39, 'unknown_external_state', 'unverified', 'S', 'unverified_horizon', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'pending', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'claimed', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'processing', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'dispatching', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'provider_accepted', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'retry_wait', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'paused', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'blocked_reconnect', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'unknown_external_state', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'reconciling', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'needs_human', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (40, 'unverified', 'published', 'E', 'receipt_evidence', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (41, 'needs_human', 'published', 'U', 'attest_published', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (41, 'unverified', 'published', 'U', 'attest_published', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (42, 'needs_human', 'retry_wait', 'U', 'attest_not_executed', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (43, 'needs_human', 'retry_wait', 'U', 'publish_late', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (44, 'needs_human', 'cancelled', 'U', 'drop_or_reschedule', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (45, 'needs_human', 'unverified', 'U', 'dismiss', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (46, 'needs_human', 'superseded_after_unknown_outcome', 'U', 'supersede', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (46, 'unverified', 'superseded_after_unknown_outcome', 'U', 'supersede', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (47, 'superseded_after_unknown_outcome', 'superseded_after_unknown_outcome', 'E', 'late_evidence', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (48, 'pending', 'cancelled', 'S', 'policy_cancel', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (48, 'claimed', 'cancelled', 'S', 'policy_cancel', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (48, 'processing', 'cancelled', 'S', 'policy_cancel', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (48, 'retry_wait', 'cancelled', 'S', 'policy_cancel', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (48, 'paused', 'cancelled', 'S', 'policy_cancel', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (48, 'blocked_reconnect', 'cancelled', 'S', 'policy_cancel', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (49, 'provider_accepted', 'needs_human', 'S', 'awaiting_user_timeout', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (50, 'none', 'pending', 'U', 'user_insert', false);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (51, 'claimed', 'needs_human', 'W', 'media_unreachable', false);

ALTER TABLE ONLY app.ledger_transitions FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.notification_kind_groups NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_requested', 'approval_requests', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_progress', 'approval_requests', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_no_approver', 'approval_requests', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_approved', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_rejected', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_changes_requested', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_undone', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_blocked', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_grant_revoked', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_invalidated', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_manifest_changed', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_withdrawn', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('operation_failed', 'post_failed', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('operation_late_evidence', 'post_failed', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('operation_missed', 'post_missed', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('held_media', 'post_held', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('drafts_day_30', 'post_held', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('needs_human', 'needs_check', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('unverified', 'needs_check', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('token_expiry', 'channel_access', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('reconnect_deadline', 'channel_access', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('feed_failing', 'feed_stopped', true, false, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('target_failing', 'channel_access', true, true, false);

ALTER TABLE ONLY app.notification_kind_groups FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.permission_codes NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('posts.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('posts.edit', 3, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('approval.decide', 2, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('publish.override', 5, true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('publish.resolve', 3, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('channels.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('channels.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('library.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('library.edit', 3, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('inbox.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('inbox.act', 3, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('analytics.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('developers.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('keys.auto_approve', 5, true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('settings.manage', 4, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('audit.read', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('portal.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('share.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('workspace.danger', 5, true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('sso.manage', 5, true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('branding.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('data.export', 4, false);

ALTER TABLE ONLY app.permission_codes FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.retention_classes NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('audit_logs', 'app.audit_logs', 'partition', NULL, '2 years', 'month');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('outbox', 'app.outbox', 'partition', NULL, '7 days', 'day');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('email_outbox', 'app.email_outbox', 'window', 'CASE WHEN state IN (''sent'', ''failed'') THEN created_at END', '30 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('auth.session', 'auth.session', 'window', 'expires_at', '7 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('auth.verification', 'auth.verification', 'window', 'expires_at', '1 day', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.session_step_ups', 'app.session_step_ups', 'window', 'at', '1 day', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.invitations', 'app.invitations', 'window', 'LEAST(accepted_at, revoked_at, expires_at)', '30 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.rate_buckets', 'app.rate_buckets', 'window', 'refilled_at', '30 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.worker_heartbeats', 'app.worker_heartbeats', 'window', 'seen_at', '7 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('auth.user_unverified', 'auth.user', 'window', 'CASE WHEN NOT email_verified
    AND NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.user_id = auth."user".id)
    AND NOT EXISTS (SELECT 1 FROM app.organization_members AS o WHERE o.user_id = auth."user".id)
    AND NOT EXISTS (SELECT 1 FROM app.invitations AS i
      WHERE i.invited_by = auth."user".id OR i.accepted_by = auth."user".id)
    THEN created_at END', '7 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.oauth_flows', 'app.oauth_flows', 'window', 'expires_at', '1 day', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.connect_challenges', 'app.connect_challenges', 'window', 'expires_at', '1 day', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.media_uploads', 'app.media_uploads', 'window', 'GREATEST(completed_at, expires_at)', '7 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.idempotency_keys', 'app.idempotency_keys', 'window', 'expires_at', '01:00:00', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.operation_attempts', 'app.operation_attempts', 'window', '(SELECT o.settled_at FROM app.operations AS o WHERE o.workspace_id = operation_attempts.workspace_id AND o.id = operation_attempts.operation_id)', '1 year', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.usage_reservations', 'app.usage_reservations', 'window', 'created_at', '1 year 1 mon', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.provider_quota_ledger', 'app.provider_quota_ledger', 'window', 'at', '7 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.provider_instance_apps', 'app.provider_instance_apps', 'window', 'CASE WHEN scopes IS NULL THEN created_at WHEN
    NOT EXISTS (SELECT 1 FROM app.oauth_flows AS f WHERE f.provider_id = provider_instance_apps.provider_id
      AND f.instance_host = provider_instance_apps.instance_host)
    AND NOT EXISTS (SELECT 1 FROM app.channels AS c WHERE c.provider_id = provider_instance_apps.provider_id
      AND c.instance_host = provider_instance_apps.instance_host)
    THEN created_at END', '1 day', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.notifications', 'app.notifications', 'window', 'created_at', '90 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.import_jobs', 'app.import_jobs', 'window', 'updated_at', '30 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.rss_items', 'app.rss_items', 'window', 'last_seen_at', '180 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.mention_cache', 'app.mention_cache', 'window', 'fetched_at', '30 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.post_versions_autosave', 'app.post_versions', 'window', 'CASE WHEN kind = ''autosave''
    AND NOT EXISTS (SELECT 1 FROM app.posts AS p WHERE p.id = post_versions.post_id
      AND p.current_version_id = post_versions.id)
    AND NOT EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = post_versions.workspace_id
      AND v.post_id = post_versions.post_id AND v.frozen_version_id = post_versions.id)
    AND NOT EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = post_versions.workspace_id
      AND o.frozen_version_id = post_versions.id)
    AND NOT EXISTS (SELECT 1 FROM app.content_comments AS cc WHERE cc.workspace_id = post_versions.workspace_id
      AND cc.version_id = post_versions.id)
    THEN CASE WHEN EXISTS (SELECT 1 FROM app.post_versions AS n WHERE n.workspace_id = post_versions.workspace_id
      AND n.post_id = post_versions.post_id AND n.kind = ''autosave'' AND n.version_no > post_versions.version_no
      ORDER BY n.version_no OFFSET 49 LIMIT 1)
      THEN ''-infinity''::timestamptz ELSE created_at END END', '30 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.portal_decision_ips', 'app.portal_decision_ips', 'window', 'created_at', '30 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.share_links', 'app.share_links', 'window', 'expires_at', '90 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.digest_runs', 'app.digest_runs', 'window', 'created_at', '90 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.notification_deliveries', 'app.notification_deliveries', 'window', 'created_at', '90 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('app.organization_invitations', 'app.organization_invitations', 'window', 'LEAST(accepted_at, revoked_at, expires_at)', '30 days', NULL);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('api_request_log', 'app.api_request_log', 'partition', NULL, '30 days', 'day');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('api_request_log_instance', 'app.api_request_log_instance', 'partition', NULL, '30 days', 'day');

ALTER TABLE ONLY app.retention_classes FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.roles NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.roles DISABLE TRIGGER roles_guard;

INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'editor', 'Editor', '{posts.view,posts.edit,channels.view,library.view,library.edit,inbox.view,inbox.act,analytics.view}', NULL);
INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'approver', 'Approver', '{posts.view,approval.decide,library.view,analytics.view}', NULL);
INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'viewer', 'Viewer', '{posts.view,library.view,inbox.view,analytics.view}', NULL);
INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'admin', 'Admin', '{posts.view,posts.edit,approval.decide,publish.resolve,channels.view,channels.manage,library.view,library.edit,inbox.view,inbox.act,analytics.view,developers.manage,settings.manage,audit.read,portal.manage,share.manage,branding.manage,data.export}', NULL);
INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'owner', 'Owner', '{posts.view,posts.edit,approval.decide,publish.override,publish.resolve,channels.view,channels.manage,library.view,library.edit,inbox.view,inbox.act,analytics.view,developers.manage,keys.auto_approve,settings.manage,workspace.danger,audit.read,portal.manage,share.manage,sso.manage,branding.manage,data.export}', NULL);

ALTER TABLE ONLY app.roles ENABLE TRIGGER roles_guard;
ALTER TABLE ONLY app.roles FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.tenant_data_catalog NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('audit_heads', 'workspace', false, false, 'kept with the audit log it signs: audit retention ends them', NULL, NULL);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('audit_logs', 'workspace', false, false, 'kept: audit retention ends its rows, never a purge', NULL, NULL);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('erasure_requests', 'workspace', false, false, 'the record that a deletion was asked and its purge ran: ids and a keyed digest only', NULL, NULL);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('digest_runs', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('email_outbox', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('idempotency_keys', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_decisions', 'workspace', true, true, NULL, '{id,workspace_id,request_id,step_no,decider_kind,decider_id,decision,cycle,claimed_identity_id,comment,fingerprint,created_at,portal_grant_id}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_policy_steps', 'workspace', true, true, NULL, '{id,workspace_id,policy_id,step_no,kind,role_key,min_approvals}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_requests', 'workspace', true, true, NULL, '{id,workspace_id,post_id,version_id,kind,policy_id,policy_version,step_plan,state,closed_reason,current_step,cycle,variant_fingerprints,requested_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_step_approvers', 'workspace', true, true, NULL, '{workspace_id,step_id,user_id}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_step_portal_contacts', 'workspace', true, true, NULL, '{workspace_id,step_id,portal_contact_id}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('audit_exports', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('bot_claims', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('channel_capability_snapshots', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('channel_credentials', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('client_review_items', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('connect_challenges', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('content_comments', 'workspace', true, true, NULL, '{id,workspace_id,post_id,version_id,anchor,visibility,author_kind,author_id,body,suggestion,applied_version_id,resolved_at,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('data_export_jobs', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('evergreen_items', 'workspace', true, true, NULL, '{id,workspace_id,pool_id,post_id,source_version_id,last_used_at,uses,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('evergreen_pools', 'workspace', true, true, NULL, '{id,workspace_id,queue_id,min_gap_days,created_by,version,last_fill_at,last_fill_status,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('hashtag_groups', 'workspace', true, true, NULL, '{id,workspace_id,name,tags,version,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('idea_posts', 'workspace', true, true, NULL, '{workspace_id,idea_id,post_id,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('ideas', 'workspace', true, true, NULL, '{id,workspace_id,title,body,status,version,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('import_rows', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('invitations', 'workspace', true, true, NULL, '{id,workspace_id,email,role_id,expires_at,accepted_at,accepted_by,revoked_at,invited_by}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('labels', 'workspace', true, true, NULL, '{id,workspace_id,name,colour,version,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('link_shortener_configs', 'workspace', true, true, NULL, '{id,workspace_id,kind,endpoint,url_field,auth_header,response_path,generation,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('media_uploads', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('mention_cache', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('notification_deliveries', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('notification_preferences', 'workspace', true, true, NULL, '{workspace_id,member_id,event_type,channel,enabled,digest_frequency,digest_local_time,digest_tz,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('notification_targets', 'workspace', true, true, NULL, '{id,workspace_id,kind,name,event_groups,generation,consecutive_failures,failing_since,last_error_code,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('notifications', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('oauth_flows', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operation_attempts', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operation_media', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operation_resolutions', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operations', 'workspace', true, true, NULL, '{id,workspace_id,target_kind,variant_id,reply_target_id,moderation_target_id,channel_id,provider_id,queue,kind,part_index,depends_on_operation_id,state,effect,reason_code,due_at,lateness_deadline,blocked_since,blocked_total,frozen_version_id,approval_grant_id,heartbeat_at,lease_seconds,step_cursor,provider_refs,next_attempt_at,next_check_at,poll_deadline,processing_deadline,unverified_until,next_escalation_at,attempt_count,external_id,supersedes_operation_id,superseded_by_operation_id,requested_by,created_at,updated_at,settled_at,sweep_skip_until,priority}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('import_jobs', 'workspace', true, true, NULL, '{id,workspace_id,created_by,file_name,file_sha256,state,total_rows,valid_rows,invalid_rows,imported_rows,failed_rows,created_at,updated_at,mode}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_branding', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_invitations', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_key_salts', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_members', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_sso_domains', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('outbox', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('portal_contact_identities', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('portal_contacts', 'workspace', true, true, NULL, '{id,workspace_id,email,display_name,locale,status,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('portal_decision_ips', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('portal_grants', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('post_labels', 'workspace', true, true, NULL, '{workspace_id,post_id,label_id,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('post_media', 'workspace', true, true, NULL, '{workspace_id,variant_id,position,media_id,alt_text,crop}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('provider_quota_ledger', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('queue_channels', 'workspace', true, true, NULL, '{workspace_id,queue_id,channel_id}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('queue_slot_claims', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('queue_slots', 'workspace', true, true, NULL, '{id,workspace_id,queue_id,weekday,local_time}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('recurrence_rules', 'workspace', true, true, NULL, '{id,workspace_id,template_post_id,name,rule,local_time,tz,starts_on,active,pause_reason,last_expanded_local,version,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('rss_feed_channels', 'workspace', true, true, NULL, '{workspace_id,feed_id,channel_id}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('rss_feeds', 'workspace', true, true, NULL, '{id,workspace_id,url,mode,interval_minutes,etag,last_modified,failures,next_fetch_at,last_fetched_at,last_status,last_counts,active,pause_reason,notice_streak,created_by,version,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('rss_items', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('share_link_connect', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('share_link_devices', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('share_link_items', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('share_links', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('short_links', 'workspace', true, true, NULL, '{id,workspace_id,post_id,variant_id,original,shortened,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('snippets', 'workspace', true, true, NULL, '{id,workspace_id,kind,name,body,version,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sso_group_mappings', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sso_identity', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sso_providers', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sso_session_tokens', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sync_cursors', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('templates', 'workspace', true, true, NULL, '{id,workspace_id,name,snapshot,version,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('usage_reservations', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('utm_presets', 'workspace', true, true, NULL, '{id,workspace_id,name,source,medium,campaign,content,term,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspace_branding', 'workspace', true, true, NULL, '{workspace_id,logo_media_id,primary_light,on_primary_light,primary_dark,on_primary_dark,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspace_key_salts', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspace_members', 'workspace', true, true, NULL, '{id,workspace_id,user_id,role_id,status}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_grants', 'workspace', false, true, NULL, NULL, 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_policies', 'workspace', true, true, NULL, '{id,workspace_id,active,allow_owner_override,deletes_need_approval,covered_origins,version,created_at,updated_at}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('channels', 'workspace', true, true, NULL, '{id,workspace_id,provider_id,account_kind,provider_account_id,instance_host,display_name,handle,nickname,avatar,connection_state,state_reason,health,health_checked_at,disconnected_at,reconnect_deadline,token_expires_at,capability_epoch,disabled_from_state,connected_via_share_link_id}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('media_assets', 'workspace', true, true, NULL, '{id,workspace_id,object_key,file_name,mime,byte_size,width,height,duration_ms,codec_facts,sha256,state,reject_reason,in_library,tags,source,source_ref,created_by,created_at,deleted_at,object_removed_at,unreferenced_since}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('media_derivatives', 'workspace', false, true, NULL, NULL, 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operation_evidence', 'workspace', true, true, NULL, '{id,workspace_id,operation_id,part_index,kind,level,outcome_kind,external_id,permalink,observed_at,source}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('post_variants', 'workspace', true, true, NULL, '{id,workspace_id,post_id,channel_id,locale,post_type,text,parts,settings,schedule_state,local_due,due_tz,due_at,frozen_version_id,presence,external_id,permalink,published_at,created_at,updated_at,publish_now,due_disambiguation}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('posts', 'workspace', true, true, NULL, '{id,workspace_id,author_kind,author_id,origin,status,targets_total,targets_published,targets_published_not_live,current_version_id,first_due_at,published_at,deleted_at,created_at,updated_at,queue_id,queue_slot_at,recurrence_rule_id,occurrence_local,campaign_id,evergreen_item_id}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('roles', 'workspace', true, true, NULL, '{id,workspace_id,key,name,permissions,archived_at}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('campaigns', 'workspace', true, true, NULL, '{id,workspace_id,name,colour,archived_at,version,created_at,updated_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('post_versions', 'workspace', true, true, NULL, '{id,workspace_id,post_id,version_no,kind,snapshot,snapshot_hash,created_by,created_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('queues', 'workspace', true, true, NULL, '{id,workspace_id,name,tz,paused_at,version,created_at,updated_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspaces', 'organization', true, true, NULL, '{id,organization_id,name,slug,colour,avatar,default_tz,lateness_tolerance,region,deletion_requested_at,archived_at,week_start,weekend_days,portal_default_locale,audit_retention_months}', 3);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('import_media', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('api_request_log', 'workspace', false, false, 'kept: thirty-day retention drops its leaves, never a purge', NULL, NULL);

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;

-- Creating a leaf needs the parent's owner, so the first partitions of every partitioned table are made as that role,
-- exactly as the daily job makes the later ones.
SET ROLE shoutory_definer;
SELECT app.ensure_partitions();
RESET ROLE;
