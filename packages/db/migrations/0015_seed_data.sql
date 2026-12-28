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
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (10, 'claimed', 'failed', 'X', 'lease_expired_or_drain', true);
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
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (19, 'dispatching', 'pending', 'W', 'no_effect_retry', false);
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
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (52, 'pending', 'cancelled', 'E', 'late_proof_stops_resend', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (52, 'claimed', 'cancelled', 'E', 'late_proof_stops_resend', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (52, 'processing', 'cancelled', 'E', 'late_proof_stops_resend', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (52, 'retry_wait', 'cancelled', 'E', 'late_proof_stops_resend', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (52, 'paused', 'cancelled', 'E', 'late_proof_stops_resend', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (52, 'blocked_reconnect', 'cancelled', 'E', 'late_proof_stops_resend', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (52, 'needs_human', 'cancelled', 'E', 'late_proof_stops_resend', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (53, 'superseded_after_unknown_outcome', 'published', 'E', 'late_proof', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (53, 'cancelled', 'published', 'E', 'late_proof', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (53, 'failed', 'published', 'E', 'late_proof', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (53, 'missed', 'published', 'E', 'late_proof', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'pending', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'claimed', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'processing', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'dispatching', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'provider_accepted', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'retry_wait', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'paused', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'blocked_reconnect', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'unknown_external_state', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (54, 'reconciling', 'needs_human', 'S', 'restored', true);
INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES (55, 'none', 'published', 'U', 'went_out', false);

ALTER TABLE ONLY app.ledger_transitions FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.audit_access_actions NO FORCE ROW LEVEL SECURITY;

-- A test holds these rows equal to the table in core.
INSERT INTO app.audit_access_actions (action, answer) VALUES
  ('agent_policy.saved', 'replay'), ('api_key.created', 'none'), ('api_key.reassigned', 'replay'),
  ('api_key.revoked', 'replay'), ('oauth.client_refused', 'none'), ('oauth.client_deleted', 'replay'),
  ('oauth.client_registered', 'none'), ('oauth.client_updated', 'name'), ('oauth.grant_created', 'none'),
  ('oauth.grant_revoked', 'replay'), ('oauth.grant_scopes_changed', 'replay'), ('approval.ask_cancelled', 'none'),
  ('approval.decided', 'none'), ('approval.policy_deactivated', 'name'), ('approval.policy_saved', 'name'),
  ('approval.requested', 'none'), ('approval.undone', 'none'), ('approval.withdrawn', 'none'),
  ('audit.export_requested', 'none'), ('audit.retention_changed', 'none'), ('auth.admin_link_printed', 'none'),
  ('auth.account_handover', 'replay'), ('auth.admin_link_used', 'none'), ('auth.password_link_used', 'none'), ('auth.email_change', 'replay'),
  ('auth.factor_change', 'replay'),
  ('auth.password_change', 'replay'), ('auth.recovery_codes_change', 'replay'), ('auth.sign_in', 'none'),
  ('auth.social_link', 'none'), ('auth.social_unlink', 'replay'), ('auth.sso_link', 'none'),
  ('auth.step_up', 'none'), ('branding.organization_saved', 'none'), ('branding.sender_checked', 'none'),
  ('branding.workspace_saved', 'none'), ('campaign.archived', 'none'), ('campaign.created', 'none'),
  ('campaign.updated', 'none'), ('channel.connect_refused', 'none'), ('channel.confirmed', 'none'),
  ('channel.defaults_set', 'none'), ('channel.connected', 'none'), ('channel.disabled', 'name'),
  ('channel.disconnected', 'replay'), ('channel.enabled', 'none'), ('channel.reconnect_needed', 'none'),
  ('channel.renamed', 'none'), ('workspace.updated', 'none'),
  ('organization.owner_set', 'none'), ('workspace.owner_set', 'none'),
  ('comment.visibility_changed', 'none'), ('comment.deleted', 'none'), ('erasure.applied', 'none'),
  ('erasure.requested', 'none'), ('evergreen.item_added', 'none'), ('evergreen.item_removed', 'none'),
  ('evergreen.pool_created', 'none'), ('evergreen.pool_deleted', 'none'), ('evergreen.pool_updated', 'none'),
  ('export.requested', 'none'), ('instance.copy_dismissed', 'none'), ('feed.created', 'none'), ('feed.deleted', 'name'), ('feed.paused', 'name'),
  ('feed.resumed', 'none'), ('feed.updated', 'none'), ('flag.override_set', 'none'),
  ('hashtag.group_created', 'none'), ('hashtag.group_deleted', 'none'), ('hashtag.group_updated', 'none'),
  ('idea.converted', 'none'), ('idea.created', 'none'), ('idea.deleted', 'none'), ('idea.updated', 'none'),
  ('import.cancelled', 'none'), ('import.committed', 'none'), ('import.staged', 'none'),
  ('import.validated', 'none'), ('instance.app_replaced', 'name'), ('instance.app_stored', 'none'),
  ('instance.notice_cleared', 'none'), ('instance.notice_set', 'none'),
  ('instance.setting_set', 'name'), ('instance.social_provider_set', 'name'), ('invitation.accepted', 'none'),
  ('invitation.created', 'none'), ('invitation.revoked', 'none'), ('label.created', 'none'),
  ('label.deleted', 'none'), ('label.updated', 'none'), ('member.left', 'replay'),
  ('member.approval_requirement_changed', 'replay'), ('member.removed', 'replay'),
  ('member.role_changed', 'replay'), ('operation.cancelled', 'none'), ('operation.resolved', 'none'),
  ('organization.created', 'none'), ('organization.deletion_requested', 'replay'),
  ('organization.deletion_restored', 'replay'), ('organization.invitation_accepted', 'none'),
  ('organization.invitation_created', 'none'), ('organization.invitation_revoked', 'none'),
  ('organization.member_removed', 'replay'), ('organization.purged', 'none'), ('portal.comment_created', 'none'),
  ('portal.contact_added', 'none'), ('portal.contact_disabled', 'replay'), ('portal.contact_enabled', 'replay'),
('portal.grant_issued', 'none'), ('portal.grant_revoked', 'none'),
  ('portal.handed_links_off', 'replay'), ('portal.handed_links_on', 'none'),
  ('portal.link_locked', 'none'), ('portal.link_opened', 'none'), ('portal.new_link_requested', 'none'),
  ('post.campaign_set', 'none'), ('post.delete_requested', 'none'), ('post.discarded', 'none'),
  ('post.edit_requested', 'none'), ('post.held', 'none'), ('post.labels_set', 'none'),
  ('post.publish_now', 'none'), ('post.queued', 'none'), ('post.released', 'none'), ('post.rescheduled', 'none'),
  ('post.resumed', 'none'), ('post.scheduled', 'none'), ('post.undiscarded', 'none'),
  ('post.unscheduled', 'none'), ('post.went_out', 'none'), ('queue.created', 'none'), ('queue.deleted', 'none'),
  ('queue.paused', 'name'), ('queue.resumed', 'none'), ('queue.updated', 'none'),
  ('notification.target_created', 'none'), ('notification.target_deleted', 'replay'),
  ('notification.target_rotated', 'replay'), ('recurrence.created', 'none'), ('recurrence.deleted', 'name'),
  ('recurrence.paused', 'name'), ('recurrence.resumed', 'none'), ('recurrence.updated', 'none'),
  ('restore.confirmed', 'none'), ('restore.held', 'none'), ('role.archived', 'none'), ('role.created', 'none'),
  ('role.updated', 'replay'), ('share.commented', 'none'), ('share.created', 'none'),
  ('share.link_locked', 'none'), ('share.opened', 'none'), ('share.revoked', 'none'),
  ('shortener.deleted', 'none'), ('shortener.saved', 'none'), ('snippet.created', 'none'),
  ('snippet.deleted', 'none'), ('snippet.updated', 'none'), ('sso.break_glass_set', 'replay'),
  ('sso.break_glass_used', 'none'), ('sso.domain_added', 'none'), ('sso.domain_lapsed', 'none'),
  ('sso.domain_verified', 'none'), ('sso.enforcement_changed', 'replay'), ('sso.mapping_changed', 'name'),
  ('sso.provider_saved', 'name'), ('sso.session_lifetime_changed', 'name'), ('template.applied', 'none'),
  ('template.created', 'none'), ('template.deleted', 'none'), ('template.updated', 'none'),
  ('user.password_link_created', 'none'), ('user.reinstated', 'replay'), ('user.suspended', 'replay'), ('utm.preset_deleted', 'none'),
  ('utm.preset_saved', 'none'), ('webhook_delivery.redelivered', 'none'), ('webhook_endpoint.changed', 'replay'),
  ('webhook_endpoint.created', 'none'), ('webhook_endpoint.disabled', 'replay'),
  ('webhook_endpoint.reenabled', 'replay'), ('webhook_endpoint.secret_rotated', 'replay'),
  ('webhook_endpoint.tested', 'none'), ('workspace.archived', 'replay'), ('workspace.created', 'none'),
  ('workspace.deletion_requested', 'replay'), ('workspace.deletion_restored', 'replay'),
  ('workspace.notes_saved', 'none'), ('workspace.owner_transferred', 'replay'), ('workspace.purged', 'none'),
  ('workspace.restored', 'replay');

ALTER TABLE ONLY app.audit_access_actions FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.notification_kind_groups NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_requested', 'approval_requests', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('approval_reminder', 'approval_requests', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('agent_budget_request', 'approval_requests', true, true, false);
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
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('client_hold', 'approval_results', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('operation_failed', 'post_failed', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('operation_late_evidence', 'post_failed', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('operation_missed', 'post_missed', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('held_media', 'post_held', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('drafts_day_30', 'post_held', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('needs_human', 'needs_check', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('unverified', 'needs_check', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('token_expiry', 'channel_access', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('reconnect_deadline', 'channel_access', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('channel_at_risk', 'channel_access', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('post_published', 'published', false, false, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('feed_failing', 'feed_stopped', true, false, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('target_failing', 'channel_access', true, true, false);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('webhook_disabled', 'webhooks', true, true, false);

ALTER TABLE ONLY app.notification_kind_groups FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.permission_codes NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('posts.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('posts.edit', 3, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('approval.decide', 2, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('publish.resolve', 3, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('channels.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('channels.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('library.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('library.edit', 3, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('inbox.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('inbox.act', 3, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('analytics.view', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('developers.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('settings.manage', 4, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('audit.read', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('portal.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('share.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('workspace.danger', 5, true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('sso.manage', 5, true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('branding.manage', 1, false);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('data.export', 4, false);

ALTER TABLE ONLY app.permission_codes FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.restore_state NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.restore_state DEFAULT VALUES;

ALTER TABLE ONLY app.restore_state FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.status_causes NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.status_causes DEFAULT VALUES;

ALTER TABLE ONLY app.status_causes FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.retention_classes NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('audit_logs', 'app.audit_logs', 'partition', NULL, '2 years', 'month');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('outbox', 'app.outbox', 'partition', NULL, '7 days', 'day');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('email_outbox', 'app.email_outbox', 'window', 'CASE WHEN state IN (''sent'', ''failed'') THEN created_at END', '30 days', 'state IN (''sent'', ''failed'') AND created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('auth.session', 'auth.session', 'window', 'expires_at', '7 days', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('auth.verification', 'auth.verification', 'window', 'expires_at', '1 day', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.session_step_ups', 'app.session_step_ups', 'window', 'at', '1 day', 'at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.post_undo', 'app.post_undo', 'window', 'expires_at', '1 hour', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.admin_links', 'app.admin_links', 'window', 'expires_at', '1 day', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.api_keys', 'app.api_keys', 'window', 'LEAST(revoked_at, expires_at)', '90 days', 'LEAST(revoked_at, expires_at) < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.oauth_workspace_grants', 'app.oauth_workspace_grants', 'window', 'revoked_at', '90 days', 'revoked_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.agent_budget_counters', 'app.agent_budget_counters', 'window', 'day', '90 days', 'day <= ($1)::date');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('auth.oauth_access_token', 'auth.oauth_access_token', 'window', 'expires_at', '7 days', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('auth.oauth_refresh_token', 'auth.oauth_refresh_token', 'window', 'expires_at', '7 days', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('auth.device_code', 'auth.device_code', 'window', 'expires_at', '1 day', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.invitations','app.invitations', 'window', 'LEAST(accepted_at, revoked_at, expires_at)', '30 days', 'LEAST(accepted_at, revoked_at, expires_at) < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.rate_buckets', 'app.rate_buckets', 'window', 'refilled_at', '30 days', 'refilled_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.worker_heartbeats', 'app.worker_heartbeats', 'window', 'seen_at', '7 days', 'seen_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.copy_minutes', 'app.copy_minutes', 'window', 'minute', '7 days', 'minute < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('auth.user_unverified', 'auth.user', 'window', 'CASE WHEN NOT email_verified
    AND NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.user_id = auth."user".id)
    AND NOT EXISTS (SELECT 1 FROM app.organization_members AS o WHERE o.user_id = auth."user".id)
    AND NOT EXISTS (SELECT 1 FROM app.user_profiles AS p
      WHERE p.user_id = auth."user".id AND p.joined_by_link_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM app.invitations AS i
      WHERE i.invited_by = auth."user".id OR i.accepted_by = auth."user".id
        OR (i.email = lower(auth."user".email) AND i.accepted_at IS NULL AND i.revoked_at IS NULL
          AND i.expires_at > now()))
    AND NOT EXISTS (SELECT 1 FROM app.organization_invitations AS i
      WHERE i.invited_by = auth."user".id OR i.accepted_by = auth."user".id
        OR (i.email = lower(auth."user".email) AND i.accepted_at IS NULL AND i.revoked_at IS NULL
          AND i.expires_at > now()))
    THEN created_at END', '7 days', 'NOT email_verified AND created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('auth.oauth_client_never_granted', 'auth.oauth_client', 'window', 'CASE WHEN registration_kind IN (''cimd'', ''dcr'')
    AND NOT EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g
      WHERE g.client_id = oauth_client.client_id)
    THEN created_at END', '7 days', 'registration_kind IN (''cimd'', ''dcr'') AND created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('auth.oauth_client_ended', 'auth.oauth_client', 'window', 'CASE WHEN registration_kind IN (''cimd'', ''dcr'')
    AND EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g
      WHERE g.client_id = oauth_client.client_id)
    AND NOT EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g
      WHERE g.client_id = oauth_client.client_id AND g.revoked_at IS NULL)
    THEN GREATEST(created_at, (SELECT max(g.last_used_at) FROM app.oauth_workspace_grants AS g
      WHERE g.client_id = oauth_client.client_id), (SELECT max(g.revoked_at) FROM app.oauth_workspace_grants AS g
      WHERE g.client_id = oauth_client.client_id)) END', '30 days', 'registration_kind IN (''cimd'', ''dcr'') AND created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.oauth_flows','app.oauth_flows', 'window', 'expires_at', '1 day', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.connect_challenges', 'app.connect_challenges', 'window', 'expires_at', '1 day', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.media_uploads', 'app.media_uploads', 'window', 'GREATEST(completed_at, expires_at)', '7 days', 'GREATEST(completed_at, expires_at) < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.media_upload_links', 'app.media_upload_links', 'window', 'expires_at', '7 days', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.idempotency_keys', 'app.idempotency_keys', 'window', 'expires_at', '01:00:00', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.operation_attempts', 'app.operation_attempts', 'window', '(SELECT o.settled_at FROM app.operations AS o WHERE o.workspace_id = operation_attempts.workspace_id AND o.id = operation_attempts.operation_id)', '1 year', 'started_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.usage_reservations', 'app.usage_reservations', 'window', 'created_at', '1 year 1 mon', 'created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.provider_quota_ledger', 'app.provider_quota_ledger', 'window', 'at', '7 days', 'at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.provider_instance_apps', 'app.provider_instance_apps', 'window', 'CASE WHEN scopes IS NULL THEN created_at WHEN
    NOT EXISTS (SELECT 1 FROM app.oauth_flows AS f WHERE f.provider_id = provider_instance_apps.provider_id
      AND f.instance_host = provider_instance_apps.instance_host)
    AND NOT EXISTS (SELECT 1 FROM app.channels AS c WHERE c.provider_id = provider_instance_apps.provider_id
      AND c.instance_host = provider_instance_apps.instance_host)
    THEN created_at END', '1 day', 'created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.notifications', 'app.notifications', 'window', 'created_at', '90 days', 'created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.import_jobs', 'app.import_jobs', 'window', 'updated_at', '30 days', 'updated_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.rss_items', 'app.rss_items', 'window', 'last_seen_at', '180 days', 'last_seen_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.mention_cache', 'app.mention_cache', 'window', 'fetched_at', '30 days', 'fetched_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.post_versions_autosave', 'app.post_versions', 'window', 'CASE WHEN kind = ''autosave''
    AND NOT app.post_version_named(post_versions.workspace_id, post_versions.post_id, post_versions.id)
    THEN created_at END', '30 days', 'kind = ''autosave'' AND created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.posts_discarded', 'app.posts', 'window', 'CASE WHEN NOT EXISTS (SELECT 1 FROM app.post_variants AS v
      JOIN app.operations AS o ON o.workspace_id = v.workspace_id AND o.variant_id = v.id
      WHERE v.workspace_id = posts.workspace_id AND v.post_id = posts.id) THEN deleted_at END', '30 days', 'deleted_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.portal_decision_ips', 'app.portal_decision_ips', 'window', 'created_at', '30 days', 'created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.share_links', 'app.share_links', 'window', 'expires_at', '90 days', 'expires_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.digest_runs', 'app.digest_runs', 'window', 'created_at', '90 days', 'created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.notification_deliveries', 'app.notification_deliveries', 'window', 'created_at', '90 days', 'created_at < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES ('app.organization_invitations', 'app.organization_invitations', 'window', 'LEAST(accepted_at, revoked_at, expires_at)', '30 days', 'LEAST(accepted_at, revoked_at, expires_at) < $1');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('api_request_log', 'app.api_request_log', 'partition', NULL, '30 days', 'day');
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('api_request_log_instance', 'app.api_request_log_instance', 'partition', NULL, '30 days', 'day');

ALTER TABLE ONLY app.retention_classes FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.roles NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.roles DISABLE TRIGGER roles_guard;

INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'editor', 'Editor', '{posts.view,posts.edit,channels.view,library.view,library.edit,inbox.view,inbox.act,analytics.view}', NULL);
INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'approver', 'Approver', '{posts.view,approval.decide,library.view,analytics.view}', NULL);
INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'viewer', 'Viewer', '{posts.view,library.view,inbox.view,analytics.view}', NULL);
INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'admin', 'Admin', '{posts.view,posts.edit,approval.decide,publish.resolve,channels.view,channels.manage,library.view,library.edit,inbox.view,inbox.act,analytics.view,developers.manage,settings.manage,audit.read,portal.manage,share.manage,branding.manage,data.export}', NULL);
INSERT INTO app.roles (workspace_id, key, name, permissions, archived_at) VALUES (NULL, 'owner', 'Owner', '{posts.view,posts.edit,approval.decide,publish.resolve,channels.view,channels.manage,library.view,library.edit,inbox.view,inbox.act,analytics.view,developers.manage,settings.manage,workspace.danger,audit.read,portal.manage,share.manage,sso.manage,branding.manage,data.export}', NULL);

ALTER TABLE ONLY app.roles ENABLE TRIGGER roles_guard;
ALTER TABLE ONLY app.roles FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.tenant_data_catalog NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('audit_heads', 'workspace', false, false, 'kept with the audit log it signs: audit retention ends them', NULL, NULL);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('audit_logs', 'workspace', false, false, 'kept: audit retention ends its rows, never a purge', NULL, NULL);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('erasure_requests', 'workspace', false, false, 'the record that a deletion was asked and its purge ran: ids and a keyed digest only', NULL, NULL);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('digest_runs', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('email_outbox', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('idempotency_keys', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_decisions', 'workspace', true, true, NULL, '{id,workspace_id,request_id,step_no,decider_kind,decider_id,decision,cycle,claimed_identity_id,comment,fingerprint,created_at,portal_grant_id,handed_by,acted_for}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_policy_steps', 'workspace', true, true, NULL, '{id,workspace_id,policy_id,step_no,kind,role_key,min_approvals}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_requests', 'workspace', true, true, NULL, '{id,workspace_id,post_id,version_id,kind,policy_id,policy_version,step_plan,state,closed_reason,current_step,cycle,variant_fingerprints,requested_by,created_at,updated_at}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_step_approvers', 'workspace', true, true, NULL, '{workspace_id,step_id,user_id}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_step_portal_contacts', 'workspace', true, true, NULL, '{workspace_id,step_id,portal_contact_id}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('audit_exports', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('bot_claims', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('channel_capability_snapshots', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('channel_credentials', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('client_review_items', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('connect_challenges', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('content_comments', 'workspace', true, true, NULL, '{id,workspace_id,post_id,version_id,anchor,visibility,author_kind,author_id,body,suggestion,applied_version_id,resolved_at,created_at,author_name,edited_at,deleted_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('data_export_jobs', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('evergreen_items', 'workspace', true, true, NULL, '{id,workspace_id,pool_id,post_id,source_version_id,last_used_at,uses,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('evergreen_pools', 'workspace', true, true, NULL, '{id,workspace_id,queue_id,min_gap_days,created_by,version,last_fill_at,last_fill_status,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('hashtag_groups', 'workspace', true, true, NULL, '{id,workspace_id,name,tags,version,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('idea_posts', 'workspace', true, true, NULL, '{workspace_id,idea_id,post_id,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('ideas', 'workspace', true, true, NULL, '{id,workspace_id,title,body,status,version,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('import_rows', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('invitations', 'workspace', true, true, NULL, '{id,workspace_id,email,role_id,expires_at,accepted_at,accepted_by,revoked_at,invited_by}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('labels', 'workspace', true, true, NULL, '{id,workspace_id,name,colour,version,created_at,updated_at}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('link_shortener_configs', 'workspace', true, true, NULL, '{id,workspace_id,kind,endpoint,url_field,auth_header,response_path,generation,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('media_uploads', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('media_upload_links', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('mention_cache', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('notification_deliveries', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('notification_preferences', 'workspace', true, true, NULL, '{workspace_id,member_id,event_type,channel,enabled,digest_frequency,digest_local_time,digest_tz,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('notification_targets', 'workspace', true, true, NULL, '{id,workspace_id,kind,name,event_groups,generation,consecutive_failures,failing_since,last_error_code,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('notifications', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('oauth_flows', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operation_attempts', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operation_media', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operation_resolutions', 'workspace', false, true, NULL, NULL, -1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operations', 'workspace', true, true, NULL, '{id,workspace_id,target_kind,variant_id,reply_target_id,moderation_target_id,channel_id,provider_id,queue,kind,part_index,depends_on_operation_id,state,effect,reason_code,due_at,lateness_deadline,blocked_since,blocked_total,frozen_version_id,approval_grant_id,heartbeat_at,lease_seconds,step_cursor,provider_refs,next_attempt_at,next_check_at,poll_deadline,processing_deadline,unverified_until,next_escalation_at,attempt_count,external_id,supersedes_operation_id,superseded_by_operation_id,requested_by,created_at,updated_at,settled_at,sweep_skip_until,priority}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('import_jobs', 'workspace', true, true, NULL, '{id,workspace_id,created_by,file_name,file_sha256,state,total_rows,valid_rows,invalid_rows,imported_rows,failed_rows,created_at,updated_at,mode}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_branding', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_invitations', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_key_salts', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_members', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('organization_sso_domains', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('outbox', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('portal_contact_identities', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('portal_contacts', 'workspace', true, true, NULL, '{id,workspace_id,email,display_name,locale,status,created_at}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('portal_decision_ips', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('portal_grants', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('post_labels', 'workspace', true, true, NULL, '{workspace_id,post_id,label_id,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('post_media', 'workspace', true, true, NULL, '{workspace_id,variant_id,position,media_id,alt_text,crop,role}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('provider_quota_ledger', 'workspace', false, true, NULL, NULL, -1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('queue_channels', 'workspace', true, true, NULL, '{workspace_id,queue_id,channel_id}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('queue_slot_claims', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('post_undo', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('queue_slots', 'workspace', true, true, NULL, '{id,workspace_id,queue_id,weekday,local_time}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('recurrence_rules', 'workspace', true, true, NULL, '{id,workspace_id,template_post_id,name,rule,local_time,tz,starts_on,active,pause_reason,last_expanded_local,version,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('rss_feed_channels', 'workspace', true, true, NULL, '{workspace_id,feed_id,channel_id}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('rss_feeds', 'workspace', true, true, NULL, '{id,workspace_id,url,mode,interval_minutes,etag,last_modified,failures,next_fetch_at,last_fetched_at,last_status,last_counts,active,pause_reason,notice_streak,created_by,version,created_at,updated_at,queue_id,daily_cap,add_signature}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('rss_items', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('share_link_connect', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('share_link_devices', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('share_link_items', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('share_links', 'workspace', false, true, NULL, NULL, 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('short_links', 'workspace', true, true, NULL, '{id,workspace_id,post_id,variant_id,original,shortened,created_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('snippets', 'workspace', true, true, NULL, '{id,workspace_id,kind,name,body,version,created_by,created_at,updated_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sso_group_mappings', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sso_identity', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sso_providers', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sso_session_tokens', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('sync_cursors', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('templates', 'workspace', true, true, NULL, '{id,workspace_id,name,snapshot,version,created_by,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('usage_reservations', 'workspace', false, true, NULL, NULL, -1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('utm_presets', 'workspace', true, true, NULL, '{id,workspace_id,name,source,medium,campaign,content,term,created_by,created_at,updated_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspace_branding', 'workspace', true, true, NULL, '{workspace_id,logo_media_id,primary_light,on_primary_light,primary_dark,on_primary_dark,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspace_key_salts', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspace_members', 'workspace', true, true, NULL, '{id,workspace_id,user_id,role_id,status,needs_approval}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_grants', 'workspace', false, true, NULL, NULL, 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('approval_policies', 'workspace', true, true, NULL, '{id,workspace_id,active,deletes_need_approval,covered_origins,version,created_at,updated_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('channels', 'workspace', true, true, NULL, '{id,workspace_id,provider_id,account_kind,provider_account_id,instance_host,display_name,handle,nickname,avatar,connection_state,state_reason,health,health_checked_at,disconnected_at,reconnect_deadline,token_expires_at,capability_epoch,disabled_from_state,connected_via_share_link_id,default_signature_id,default_utm_preset_id,health_episode,health_refused}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('media_assets', 'workspace', true, true, NULL, '{id,workspace_id,object_key,file_name,mime,byte_size,width,height,duration_ms,codec_facts,sha256,state,reject_reason,in_library,tags,source,source_ref,created_by,created_at,deleted_at,object_removed_at,unreferenced_since,alt_text}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('media_derivatives', 'workspace', false, true, NULL, NULL, 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('operation_evidence', 'workspace', true, true, NULL, '{id,workspace_id,operation_id,part_index,kind,level,outcome_kind,external_id,permalink,observed_at,source}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('post_variants', 'workspace', true, true, NULL, '{id,workspace_id,post_id,channel_id,locale,post_type,text,parts,settings,schedule_state,local_due,due_tz,due_at,frozen_version_id,presence,external_id,permalink,published_at,created_at,updated_at,publish_now,due_disambiguation,card,held_at,held_by_contact}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('posts', 'workspace', true, true, NULL, '{id,workspace_id,author_kind,author_id,origin,status,targets_total,targets_published,targets_published_not_live,current_version_id,first_due_at,published_at,deleted_at,created_at,updated_at,queue_id,queue_slot_at,recurrence_rule_id,occurrence_local,campaign_id,evergreen_item_id,approval_asked_by}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('roles', 'workspace', true, true, NULL, '{id,workspace_id,key,name,permissions,archived_at}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('campaigns', 'workspace', true, true, NULL, '{id,workspace_id,name,colour,archived_at,version,created_at,updated_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('post_versions', 'workspace', true, true, NULL, '{id,workspace_id,post_id,version_no,kind,snapshot,snapshot_hash,created_by,created_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('queues', 'workspace', true, true, NULL, '{id,workspace_id,name,tz,paused_at,version,created_at,updated_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspaces', 'organization', true, true, NULL, '{id,organization_id,name,slug,colour,avatar,default_tz,lateness_tolerance,region,deletion_requested_at,archived_at,week_start,weekend_days,portal_default_locale,audit_retention_months,portal_handed_links}', 3);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('import_media', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('api_keys', 'organization', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('api_key_workspaces', 'workspace', false, true, NULL, NULL, 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('oauth_workspace_grants', 'workspace', false, true, NULL, NULL, 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspace_notes', 'workspace', true, true, NULL, '{workspace_id,body,version,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('agent_policies', 'workspace', true, true, NULL, '{id,workspace_id,api_key_id,oauth_grant_id,mode,daily_post_cap,allowed_kinds,version,created_at,updated_at}', 2);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('agent_budget_counters', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('agent_post_units', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('agent_people', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('api_request_log', 'workspace', false, false, 'kept: thirty-day retention drops its leaves, never a purge', NULL, NULL);

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;

-- The purposes under which the definer role may use each table, and the policies built from them: one policy per
-- table and command, naming every purpose of that command.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('api_request_log', 'insert', 'api_log_write', false),
  ('api_request_log_instance', 'select', 'api_log_instance_read', false),
  ('api_request_log_instance', 'insert', 'api_log_write', false),
  ('approval_decisions', 'select', 'approval_core', false),
  ('approval_decisions', 'select', 'erasure_apply', false),
  ('approval_decisions', 'select', 'export_run', false),
  ('approval_decisions', 'select', 'notice_recipients', false),
  ('approval_decisions', 'select', 'notification_fan_out', false),
  ('approval_decisions', 'select', 'portal_session', false),
  ('approval_decisions', 'select', 'purge_rows', false),
  ('approval_decisions', 'insert', 'approval_core', false),
  ('approval_decisions', 'delete', 'purge_rows', false),
  ('approval_grants', 'select', 'admit_due_targets', false),
  ('approval_grants', 'select', 'approval_core', false),
  ('approval_grants', 'select', 'notice_candidates', false),
  ('approval_grants', 'select', 'portal_session', false),
  ('approval_grants', 'select', 'purge_rows', false),
  ('approval_grants', 'insert', 'approval_core', false),
  ('approval_grants', 'update', 'approval_core', true),
  ('approval_grants', 'delete', 'purge_rows', false),
  ('approval_policies', 'select', 'admit_due_targets', false),
  ('approval_policies', 'select', 'approval_core', false),
  ('approval_policies', 'select', 'approval_policy_deactivate', false),
  ('approval_policies', 'select', 'approval_policy_save', false),
  ('approval_policies', 'select', 'export_run', false),
  ('approval_policies', 'select', 'portal_grant_admin', false),
  ('approval_policies', 'select', 'purge_rows', false),
  ('approval_policies', 'select', 'role_named_in_approvals', false),
  ('approval_policies', 'insert', 'approval_policy_save', false),
  ('approval_policies', 'update', 'approval_core', true),
  ('approval_policies', 'update', 'approval_policy_deactivate', true),
  ('approval_policies', 'update', 'approval_policy_save', true),
  ('approval_policies', 'update', 'portal_grant_admin', true),
  ('approval_policies', 'delete', 'purge_rows', false),
  ('approval_policy_steps', 'select', 'approval_core', false),
  ('approval_policy_steps', 'select', 'approval_policy_save', false),
  ('approval_policy_steps', 'select', 'export_run', false),
  ('approval_policy_steps', 'select', 'purge_rows', false),
  ('approval_policy_steps', 'select', 'role_named_in_approvals', false),
  ('approval_policy_steps', 'insert', 'approval_policy_save', false),
  ('approval_policy_steps', 'update', 'approval_policy_save', true),
  ('approval_policy_steps', 'delete', 'approval_policy_save', false),
  ('approval_policy_steps', 'delete', 'purge_rows', false),
  ('approval_requests', 'select', 'approval_core', false),
  ('approval_requests', 'select', 'export_run', false),
  ('approval_requests', 'select', 'notification_fan_out', false),
  ('approval_requests', 'select', 'portal_grant_admin', false),
  ('approval_requests', 'select', 'portal_session', false),
  ('approval_requests', 'select', 'post_autosave', false),
  ('approval_requests', 'select', 'purge_expired', false),
  ('approval_requests', 'select', 'purge_rows', false),
  ('approval_requests', 'select', 'role_named_in_approvals', false),
  ('approval_requests', 'insert', 'approval_core', false),
  ('approval_requests', 'update', 'approval_core', true),
  ('approval_requests', 'update', 'purge_rows', true),
  ('approval_requests', 'select', 'notice_candidates', false),
  ('approval_requests', 'select', 'notice_recipients', false),
  ('approval_requests', 'delete', 'purge_rows', false),
  ('approval_step_approvers', 'select', 'approval_core', false),
  ('approval_step_approvers', 'select', 'approval_policy_save', false),
  ('approval_step_approvers', 'select', 'export_run', false),
  ('approval_step_approvers', 'select', 'purge_rows', false),
  ('approval_step_approvers', 'insert', 'approval_policy_save', false),
  ('approval_step_approvers', 'delete', 'approval_policy_save', false),
  ('approval_step_approvers', 'delete', 'purge_rows', false),
  ('approval_step_portal_contacts', 'select', 'approval_core', false),
  ('approval_step_portal_contacts', 'select', 'approval_policy_save', false),
  ('approval_step_portal_contacts', 'select', 'export_run', false),
  ('approval_step_portal_contacts', 'select', 'purge_rows', false),
  ('approval_step_portal_contacts', 'insert', 'approval_policy_save', false),
  ('approval_step_portal_contacts', 'delete', 'approval_policy_save', false),
  ('approval_step_portal_contacts', 'delete', 'purge_rows', false),
  ('audit_exports', 'select', 'audit_export_claim', false),
  ('audit_exports', 'select', 'audit_export_end', false),
  ('audit_exports', 'select', 'audit_export_page', false),
  ('audit_exports', 'select', 'audit_export_request', false),
  ('audit_exports', 'select', 'audit_export_sweep', false),
  ('audit_exports', 'select', 'purge_rows', false),
  ('audit_exports', 'insert', 'audit_export_request', false),
  ('audit_exports', 'update', 'audit_export_claim', true),
  ('audit_exports', 'update', 'audit_export_end', true),
  ('audit_exports', 'update', 'audit_export_request', true),
  ('audit_exports', 'delete', 'audit_export_sweep', false),
  ('audit_exports', 'delete', 'purge_rows', false),
  ('audit_heads', 'select', 'audit_append', false),
  ('audit_heads', 'select', 'audit_chain_check', false),
  ('audit_heads', 'select', 'audit_day_chains', false),
  ('audit_heads', 'select', 'audit_head_close', false),
  ('audit_heads', 'select', 'audit_heads_gone', false),
  ('audit_heads', 'select', 'audit_verify', false),
  ('audit_heads', 'select', 'purge_expired', false),
  ('audit_heads', 'insert', 'audit_append', false),
  ('audit_heads', 'update', 'audit_append', true),
  ('audit_heads', 'update', 'audit_head_close', true),
  ('audit_heads', 'delete', 'purge_expired', false),
  ('audit_logs', 'select', 'audit_chain_check', false),
  ('audit_logs', 'select', 'audit_day_chains', false),
  ('audit_logs', 'select', 'audit_export_page', false),
  ('audit_logs', 'select', 'audit_export_request', false),
  ('audit_logs', 'select', 'audit_heads_gone', false),
  ('audit_logs', 'select', 'audit_org_log', false),
  ('audit_logs', 'select', 'audit_verify', false),
  ('audit_logs', 'select', 'user_export_read', false),
  ('audit_logs', 'insert', 'audit_append', false),
  ('bot_claims', 'select', 'bot_claim', false),
  ('bot_claims', 'select', 'bot_claim_release', false),
  ('bot_claims', 'select', 'connect_challenge_hold', false),
  ('bot_claims', 'select', 'connect_challenge_match', false),
  ('bot_claims', 'select', 'connect_challenge_open_due', false),
  ('bot_claims', 'select', 'purge_rows', false),
  ('bot_claims', 'insert', 'bot_claim', false),
  ('bot_claims', 'update', 'bot_claim', true),
  ('bot_claims', 'update', 'connect_challenge_hold', true),
  ('bot_claims', 'update', 'connect_challenge_match', true),
  ('bot_claims', 'delete', 'bot_claim_release', false),
  ('bot_claims', 'delete', 'purge_rows', false),
  ('campaigns', 'select', 'campaign_archive', false),
  ('campaigns', 'select', 'campaign_save', false),
  ('campaigns', 'select', 'commit_import', false),
  ('campaigns', 'select', 'export_run', false),
  ('campaigns', 'select', 'post_campaign_set', false),
  ('campaigns', 'select', 'purge_rows', false),
  ('campaigns', 'insert', 'campaign_save', false),
  ('campaigns', 'update', 'campaign_archive', true),
  ('campaigns', 'update', 'campaign_save', true),
  ('campaigns', 'update', 'commit_import', true),
  ('campaigns', 'update', 'post_campaign_set', true),
  ('campaigns', 'delete', 'purge_rows', false),
  ('channel_capability_snapshots', 'select', 'channel_health_record', false),
  ('channel_capability_snapshots', 'select', 'purge_rows', false),
  ('channel_capability_snapshots', 'insert', 'channel_health_record', false),
  ('channel_capability_snapshots', 'delete', 'channel_health_record', false),
  ('channel_capability_snapshots', 'delete', 'purge_rows', false),
  ('channel_credentials', 'select', 'bot_claim', false),
  ('channel_credentials', 'select', 'bot_claim_release', false),
  ('channel_credentials', 'select', 'channel_connect', false),
  ('channel_credentials', 'select', 'channel_credentials_reseal_batch', false),
  ('channel_credentials', 'select', 'channel_credentials_reseal_write', false),
  ('channel_credentials', 'select', 'channel_disconnect', false),
  ('channel_credentials', 'select', 'channel_enable', false),
  ('channel_credentials', 'select', 'channels_expire_tokens', false),
  ('channel_credentials', 'select', 'channels_expiring_unrefreshable', false),
  ('channel_credentials', 'select', 'connect_link', false),
  ('channel_credentials', 'select', 'credential_destroy', false),
  ('channel_credentials', 'select', 'credential_open', false),
  ('channel_credentials', 'select', 'credential_open_revoking', false),
  ('channel_credentials', 'select', 'credential_put', false),
  ('channel_credentials', 'select', 'credential_refresh_begin', false),
  ('channel_credentials', 'select', 'credential_refresh_commit', false),
  ('channel_credentials', 'select', 'credential_refresh_fail', false),
  ('channel_credentials', 'select', 'credential_revoke_claim', false),
  ('channel_credentials', 'select', 'credentials_revoking_stale', false),
  ('channel_credentials', 'select', 'due_token_refreshes', false),
  ('channel_credentials', 'select', 'notice_candidates', false),
  ('channel_credentials', 'select', 'notice_recipients', false),
  ('channel_credentials', 'select', 'purge_revoke', false),
  ('channel_credentials', 'select', 'purge_rows', false),
  ('channel_credentials', 'select', 'sealed_key_ids', false),
  ('channel_credentials', 'insert', 'connect_link', false),
  ('channel_credentials', 'insert', 'credential_put', false),
  ('channel_credentials', 'update', 'channel_credentials_reseal_write', true),
  ('channel_credentials', 'update', 'channel_disconnect', true),
  ('channel_credentials', 'update', 'connect_link', true),
  ('channel_credentials', 'update', 'credential_destroy', true),
  ('channel_credentials', 'update', 'credential_put', true),
  ('channel_credentials', 'update', 'credential_refresh_begin', true),
  ('channel_credentials', 'update', 'credential_refresh_commit', true),
  ('channel_credentials', 'update', 'credential_refresh_fail', true),
  ('channel_credentials', 'update', 'credential_revoke_claim', true),
  ('channel_credentials', 'update', 'due_token_refreshes', true),
  ('channel_credentials', 'update', 'purge_revoke', true),
  ('channel_credentials', 'delete', 'purge_rows', false),
  ('channels', 'select', 'admit_due_targets', false),
  ('channels', 'select', 'allocate_queue_slot', false),
  ('channels', 'select', 'approval_core', false),
  ('channels', 'select', 'channel_check_begin', false),
  ('channels', 'select', 'channel_connect', false),
  ('channels', 'select', 'channel_disable', false),
  ('channels', 'select', 'channel_disconnect', false),
  ('channels', 'select', 'channel_enable', false),
  ('channels', 'select', 'channel_defaults_set', false),
  ('channels', 'select', 'channel_rename', false),
  ('channels', 'select', 'channel_health_record', false),
  ('channels', 'select', 'channel_quota_used', false),
  ('channels', 'select', 'channel_revoke_confirmed', false),
  ('channels', 'select', 'channels_expire_tokens', false),
  ('channels', 'select', 'channels_expiring_unrefreshable', false),
  ('channels', 'select', 'claim_operations', false),
  ('channels', 'select', 'confirm_linked_channel', false),
  ('channels', 'select', 'connect_challenge_put', false),
  ('channels', 'select', 'connect_link', false),
  ('channels', 'select', 'credential_open', false),
  ('channels', 'select', 'credential_open_revoking', false),
  ('channels', 'select', 'credential_put', false),
  ('channels', 'select', 'credential_refresh_commit', false),
  ('channels', 'select', 'credential_refresh_fail', false),
  ('channels', 'select', 'credentials_revoking_stale', false),
  ('channels', 'select', 'due_token_refreshes', false),
  ('channels', 'select', 'evergreen_fill_apply', false),
  ('channels', 'select', 'evergreen_pool_preview', false),
  ('channels', 'select', 'evergreen_pools_page', false),
  ('channels', 'select', 'export_run', false),
  ('channels', 'select', 'mention_cache_put', false),
  ('channels', 'select', 'notice_candidates', false),
  ('channels', 'select', 'notice_recipients', false),
  ('channels', 'select', 'channel_checks_due', false),
  ('channels', 'update', 'channel_checks_due', true),
  ('workspaces', 'select', 'channel_checks_due', false),
  ('organizations', 'select', 'channel_checks_due', false),
  ('post_variants', 'select', 'channel_checks_due', false),
  ('posts', 'select', 'channel_checks_due', false),
  ('channels', 'select', 'notification_fan_out', false),
  ('channels', 'select', 'oauth_flow_put', false),
  ('channels', 'select', 'operation_attempt_start', false),
  ('channels', 'select', 'operation_transition', false),
  ('channels', 'select', 'portal_session', false),
  ('channels', 'select', 'post_delete', false),
  ('channels', 'select', 'post_edit', false),
  ('channels', 'select', 'post_schedule', false),
  ('channels', 'select', 'post_unschedule', false),
  ('channels', 'select', 'purge_expired', false),
  ('channels', 'select', 'purge_revoke', false),
  ('channels', 'select', 'purge_rows', false),
  ('channels', 'select', 'queue_save', false),
  ('channels', 'select', 'record_feed_items', false),
  ('channels', 'select', 'recurrence_expand_apply', false),
  ('channels', 'select', 'recurrence_rules_page', false),
  ('channels', 'select', 'resolve_operation', false),
  ('channels', 'select', 'rss_feed_save', false),
  ('channels', 'select', 'rss_feeds_claim', false),
  ('channels', 'select', 'share_session', false),
  ('channels', 'select', 'sweep_blocked_moves', false),
  ('channels', 'select', 'sweep_due_moves', false),
  ('channels', 'select', 'template_save', false),
  ('channels', 'insert', 'channel_connect', false),
  ('channels', 'insert', 'connect_link', false),
  ('channels', 'update', 'admit_due_targets', true),
  ('channels', 'update', 'approval_core', true),
  ('channels', 'update', 'channel_check_begin', true),
  ('channels', 'update', 'channel_connect', true),
  ('channels', 'update', 'channel_disable', true),
  ('channels', 'update', 'channel_disconnect', true),
  ('channels', 'update', 'channel_enable', true),
  ('channels', 'update', 'channel_defaults_set', true),
  ('channels', 'update', 'channel_rename', true),
  ('channels', 'update', 'channel_health_record', true),
  ('channels', 'update', 'channel_revoke_confirmed', true),
  ('channels', 'update', 'channels_expire_tokens', true),
  ('channels', 'update', 'confirm_linked_channel', true),
  ('channels', 'update', 'connect_link', true),
  ('channels', 'update', 'credential_put', true),
  ('channels', 'update', 'credential_refresh_commit', true),
  ('channels', 'update', 'credential_refresh_fail', true),
  ('channels', 'update', 'operation_transition', true),
  ('channels', 'update', 'post_delete', true),
  ('channels', 'update', 'post_edit', true),
  ('channels', 'update', 'post_schedule', true),
  ('channels', 'update', 'post_unschedule', true),
  ('channels', 'update', 'resolve_operation', true),
  ('channels', 'update', 'sweep_blocked_moves', true),
  ('channels', 'delete', 'purge_rows', false),
  ('client_review_items', 'select', 'approval_core', false),
  ('client_review_items', 'select', 'portal_grant_admin', false),
  ('client_review_items', 'select', 'portal_session', false),
  ('client_review_items', 'select', 'post_autosave', false),
  ('client_review_items', 'select', 'purge_expired', false),
  ('client_review_items', 'select', 'purge_rows', false),
  ('client_review_items', 'insert', 'approval_core', false),
  ('client_review_items', 'insert', 'portal_grant_admin', false),
  ('client_review_items', 'update', 'portal_grant_admin', true),
  ('client_review_items', 'delete', 'purge_rows', false),
  ('connect_challenges', 'select', 'bot_claim', false),
  ('connect_challenges', 'select', 'bot_claim_release', false),
  ('connect_challenges', 'select', 'channel_connect', false),
  ('connect_challenges', 'select', 'connect_challenge_hold', false),
  ('connect_challenges', 'select', 'connect_challenge_match', false),
  ('connect_challenges', 'select', 'connect_challenge_open_due', false),
  ('connect_challenges', 'select', 'connect_challenge_put', false),
  ('connect_challenges', 'select', 'connect_challenge_renew', false),
  ('connect_challenges', 'select', 'connect_challenge_status', false),
  ('connect_challenges', 'select', 'connect_challenge_take', false),
  ('connect_challenges', 'select', 'credential_put', false),
  ('connect_challenges', 'select', 'purge_expired', false),
  ('connect_challenges', 'select', 'purge_rows', false),
  ('connect_challenges', 'select', 'sealed_key_ids', false),
  ('connect_challenges', 'insert', 'connect_challenge_put', false),
  ('connect_challenges', 'update', 'connect_challenge_hold', true),
  ('connect_challenges', 'update', 'connect_challenge_match', true),
  ('connect_challenges', 'update', 'connect_challenge_open_due', true),
  ('connect_challenges', 'update', 'connect_challenge_put', true),
  ('connect_challenges', 'update', 'connect_challenge_renew', true),
  ('connect_challenges', 'update', 'connect_challenge_take', true),
  ('connect_challenges', 'update', 'credential_put', true),
  ('connect_challenges', 'delete', 'purge_expired', false),
  ('connect_challenges', 'delete', 'purge_rows', false),
  ('content_comments', 'select', 'comment_apply', false),
  ('content_comments', 'select', 'comment_create', false),
  ('content_comments', 'select', 'comment_resolve', false),
  ('content_comments', 'select', 'comment_visibility', false),
  ('content_comments', 'select', 'export_run', false),
  ('content_comments', 'select', 'portal_session', false),
  ('content_comments', 'select', 'post_autosave', false),
  ('content_comments', 'select', 'purge_expired', false),
  ('content_comments', 'select', 'purge_rows', false),
  ('content_comments', 'select', 'recurrence_delete', false),
  ('content_comments', 'select', 'recurrence_pause', false),
  ('content_comments', 'select', 'recurrence_save', false),
  ('content_comments', 'insert', 'comment_create', false),
  ('content_comments', 'insert', 'portal_session', false),
  ('content_comments', 'insert', 'share_session', false),
  ('content_comments', 'update', 'comment_apply', true),
  ('content_comments', 'update', 'comment_resolve', true),
  ('content_comments', 'update', 'comment_visibility', true),
  ('content_comments', 'delete', 'purge_rows', false),
  ('content_comments', 'delete', 'recurrence_delete', false),
  ('content_comments', 'delete', 'recurrence_pause', false),
  ('content_comments', 'delete', 'recurrence_save', false),
  ('data_export_jobs', 'select', 'export_request', false),
  ('data_export_jobs', 'select', 'export_run', false),
  ('data_export_jobs', 'select', 'export_sweep', false),
  ('data_export_jobs', 'select', 'purge_rows', false),
  ('data_export_jobs', 'insert', 'export_request', false),
  ('data_export_jobs', 'update', 'export_run', true),
  ('data_export_jobs', 'delete', 'export_sweep', false),
  ('data_export_jobs', 'delete', 'purge_rows', false),
  ('digest_runs', 'select', 'digest_claim', false),
  ('digest_runs', 'select', 'digest_due', false),
  ('digest_runs', 'select', 'digest_state', false),
  ('digest_runs', 'select', 'purge_expired', false),
  ('digest_runs', 'select', 'purge_rows', false),
  ('digest_runs', 'insert', 'digest_claim', false),
  ('digest_runs', 'update', 'digest_claim', true),
  ('digest_runs', 'update', 'digest_due', true),
  ('digest_runs', 'delete', 'purge_expired', false),
  ('digest_runs', 'delete', 'purge_rows', false),
  ('email_outbox', 'select', 'digest_due', false),
  ('email_outbox', 'select', 'digest_state', false),
  ('email_outbox', 'select', 'email_outbox_claim', false),
  ('email_outbox', 'select', 'email_outbox_mark', false),
  ('email_outbox', 'select', 'email_outbox_reseal_batch', false),
  ('email_outbox', 'select', 'email_outbox_reseal_write', false),
  ('email_outbox', 'select', 'purge_expired', false),
  ('email_outbox', 'select', 'purge_rows', false),
  ('email_outbox', 'select', 'sealed_key_ids', false),
  ('email_outbox', 'insert', 'digest_claim', false),
  ('email_outbox', 'insert', 'email_outbox_enqueue', false),
  ('email_outbox', 'insert', 'notice_create', false),
  ('email_outbox', 'insert', 'notification_fan_out', false),
  ('email_outbox', 'insert', 'sso_break_glass_used', false),
  ('email_outbox', 'insert', 'sso_domain_reverify_fail', false),
  ('email_outbox', 'update', 'email_outbox_claim', true),
  ('email_outbox', 'update', 'email_outbox_mark', true),
  ('email_outbox', 'update', 'email_outbox_reseal_write', true),
  ('email_outbox', 'delete', 'purge_expired', false),
  ('email_outbox', 'delete', 'purge_rows', false),
  ('email_suppressions', 'select', 'email_suppression_add', false),
  ('email_suppressions', 'insert', 'email_suppression_add', false),
  ('erasure_ledger', 'select', 'erasure_apply', false),
  ('erasure_ledger', 'select', 'purge_rows', false),
  ('erasure_ledger', 'insert', 'erasure_apply', false),
  ('erasure_ledger', 'insert', 'purge_rows', false),
  ('erasure_ledger', 'update', 'erasure_apply', true),
  ('erasure_requests', 'select', 'deletion_request', false),
  ('erasure_requests', 'select', 'erasure_apply', false),
  ('erasure_requests', 'select', 'erasure_request', false),
  ('erasure_requests', 'select', 'purge_rows', false),
  ('erasure_requests', 'insert', 'deletion_request', false),
  ('erasure_requests', 'insert', 'erasure_apply', false),
  ('erasure_requests', 'insert', 'erasure_request', false),
  ('erasure_requests', 'update', 'deletion_request', true),
  ('erasure_requests', 'update', 'erasure_apply', true),
  ('erasure_requests', 'update', 'purge_rows', true),
  ('evergreen_items', 'select', 'approval_core', false),
  ('evergreen_items', 'select', 'evergreen_fill_apply', false),
  ('evergreen_items', 'select', 'evergreen_item_add', false),
  ('evergreen_items', 'select', 'evergreen_item_remove', false),
  ('evergreen_items', 'select', 'evergreen_pool_preview', false),
  ('evergreen_items', 'select', 'evergreen_pools_page', false),
  ('evergreen_items', 'select', 'export_run', false),
  ('evergreen_items', 'select', 'post_autosave', false),
  ('evergreen_items', 'select', 'purge_expired', false),
  ('evergreen_items', 'select', 'purge_rows', false),
  ('evergreen_items', 'insert', 'evergreen_item_add', false),
  ('evergreen_items', 'update', 'evergreen_fill_apply', true),
  ('evergreen_items', 'update', 'evergreen_item_add', true),
  ('evergreen_items', 'delete', 'approval_core', false),
  ('evergreen_items', 'delete', 'evergreen_item_remove', false),
  ('evergreen_items', 'delete', 'purge_rows', false),
  ('evergreen_pools', 'select', 'approval_core', false),
  ('evergreen_pools', 'select', 'evergreen_fill_apply', false),
  ('evergreen_pools', 'select', 'evergreen_item_add', false),
  ('evergreen_pools', 'select', 'evergreen_item_remove', false),
  ('evergreen_pools', 'select', 'evergreen_pool_delete', false),
  ('evergreen_pools', 'select', 'evergreen_pool_preview', false),
  ('evergreen_pools', 'select', 'evergreen_pool_save', false),
  ('evergreen_pools', 'select', 'evergreen_pools_page', false),
  ('evergreen_pools', 'select', 'export_run', false),
  ('evergreen_pools', 'select', 'purge_rows', false),
  ('evergreen_pools', 'select', 'queue_delete', false),
  ('evergreen_pools', 'insert', 'evergreen_pool_save', false),
  ('evergreen_pools', 'update', 'approval_core', true),
  ('evergreen_pools', 'update', 'evergreen_fill_apply', true),
  ('evergreen_pools', 'update', 'evergreen_item_add', true),
  ('evergreen_pools', 'update', 'evergreen_item_remove', true),
  ('evergreen_pools', 'update', 'evergreen_pool_delete', true),
  ('evergreen_pools', 'update', 'evergreen_pool_save', true),
  ('evergreen_pools', 'delete', 'evergreen_pool_delete', false),
  ('evergreen_pools', 'delete', 'purge_rows', false),
  ('feature_flag_overrides', 'select', 'feature_flag_override_set', false),
  ('feature_flag_overrides', 'select', 'flags_read', false),
  ('feature_flag_overrides', 'select', 'purge_rows', false),
  ('feature_flag_overrides', 'insert', 'feature_flag_override_set', false),
  ('feature_flag_overrides', 'update', 'feature_flag_override_set', true),
  ('feature_flag_overrides', 'delete', 'feature_flag_override_set', false),
  ('feature_flag_overrides', 'delete', 'purge_rows', false),
  ('feature_flags', 'select', 'feature_flag_override_set', false),
  ('feature_flags', 'select', 'flags_read', false),
  ('hashtag_groups', 'select', 'export_run', false),
  ('hashtag_groups', 'select', 'hashtag_group_delete', false),
  ('hashtag_groups', 'select', 'hashtag_group_save', false),
  ('hashtag_groups', 'select', 'purge_rows', false),
  ('hashtag_groups', 'insert', 'hashtag_group_save', false),
  ('hashtag_groups', 'update', 'hashtag_group_delete', true),
  ('hashtag_groups', 'update', 'hashtag_group_save', true),
  ('hashtag_groups', 'delete', 'hashtag_group_delete', false),
  ('hashtag_groups', 'delete', 'purge_rows', false),
  ('idea_posts', 'select', 'export_run', false),
  ('idea_posts', 'select', 'idea_link', false),
  ('idea_posts', 'select', 'purge_rows', false),
  ('idea_posts', 'insert', 'idea_link', false),
  ('idea_posts', 'delete', 'purge_rows', false),
  ('ideas', 'select', 'export_run', false),
  ('ideas', 'select', 'idea_delete', false),
  ('ideas', 'select', 'idea_link', false),
  ('ideas', 'select', 'idea_save', false),
  ('ideas', 'select', 'purge_rows', false),
  ('ideas', 'insert', 'idea_save', false),
  ('ideas', 'update', 'idea_delete', true),
  ('ideas', 'update', 'idea_link', true),
  ('ideas', 'update', 'idea_save', true),
  ('ideas', 'delete', 'idea_delete', false),
  ('ideas', 'delete', 'purge_rows', false),
  ('idempotency_keys', 'select', 'idem_begin', false),
  ('idempotency_keys', 'select', 'idem_finish', false),
  ('idempotency_keys', 'select', 'idem_release', false),
  ('idempotency_keys', 'select', 'purge_expired', false),
  ('idempotency_keys', 'select', 'purge_rows', false),
  ('idempotency_keys', 'insert', 'idem_begin', false),
  ('idempotency_keys', 'update', 'idem_begin', true),
  ('idempotency_keys', 'update', 'idem_finish', true),
  ('idempotency_keys', 'delete', 'idem_release', false),
  ('idempotency_keys', 'delete', 'purge_expired', false),
  ('idempotency_keys', 'delete', 'purge_rows', false),
  ('import_jobs', 'select', 'commit_import', false),
  ('import_jobs', 'select', 'export_run', false),
  ('import_jobs', 'select', 'import_cancel', false),
  ('import_jobs', 'select', 'import_commit_request', false),
  ('import_jobs', 'select', 'import_fetch_attach', false),
  ('import_jobs', 'select', 'import_fetch_begin', false),
  ('import_jobs', 'select', 'import_fetch_finish', false),
  ('import_jobs', 'select', 'import_job_read', false),
  ('import_jobs', 'select', 'import_media_mark', false),
  ('import_jobs', 'select', 'import_media_register', false),
  ('import_jobs', 'select', 'import_row_edit', false),
  ('import_jobs', 'select', 'import_rows_read', false),
  ('import_jobs', 'select', 'import_rows_set', false),
  ('import_jobs', 'select', 'import_stage', false),
  ('import_jobs', 'select', 'import_sweep', false),
  ('import_jobs', 'select', 'import_validate_request', false),
  ('import_jobs', 'select', 'purge_expired', false),
  ('import_jobs', 'select', 'purge_rows', false),
  ('import_jobs', 'insert', 'import_stage', false),
  ('import_jobs', 'update', 'commit_import', true),
  ('import_jobs', 'update', 'import_cancel', true),
  ('import_jobs', 'update', 'import_commit_request', true),
  ('import_jobs', 'update', 'import_fetch_attach', true),
  ('import_jobs', 'update', 'import_fetch_finish', true),
  ('import_jobs', 'update', 'import_media_register', true),
  ('import_jobs', 'update', 'import_row_edit', true),
  ('import_jobs', 'update', 'import_rows_set', true),
  ('import_jobs', 'update', 'import_sweep', true),
  ('import_jobs', 'update', 'import_validate_request', true),
  ('import_jobs', 'delete', 'import_cancel', false),
  ('import_jobs', 'delete', 'purge_expired', false),
  ('import_jobs', 'delete', 'purge_rows', false),
  ('import_media', 'select', 'commit_import', false),
  ('import_media', 'select', 'import_cancel', false),
  ('import_media', 'select', 'import_fetch_attach', false),
  ('import_media', 'select', 'import_media_mark', false),
  ('import_media', 'select', 'import_media_register', false),
  ('import_media', 'select', 'purge_rows', false),
  ('import_media', 'insert', 'import_media_register', false),
  ('import_media', 'update', 'import_fetch_attach', true),
  ('import_media', 'delete', 'purge_rows', false),
  ('import_rows', 'select', 'commit_import', false),
  ('import_rows', 'select', 'import_fetch_attach', false),
  ('import_rows', 'select', 'import_fetch_begin', false),
  ('import_rows', 'select', 'import_fetch_finish', false),
  ('import_rows', 'select', 'import_row_edit', false),
  ('import_rows', 'select', 'import_rows_read', false),
  ('import_rows', 'select', 'import_rows_set', false),
  ('import_rows', 'select', 'import_sweep', false),
  ('import_rows', 'select', 'import_validate_request', false),
  ('import_rows', 'select', 'purge_rows', false),
  ('import_rows', 'insert', 'import_stage', false),
  ('import_rows', 'update', 'commit_import', true),
  ('import_rows', 'update', 'import_fetch_attach', true),
  ('import_rows', 'update', 'import_fetch_begin', true),
  ('import_rows', 'update', 'import_fetch_finish', true),
  ('import_rows', 'update', 'import_row_edit', true),
  ('import_rows', 'update', 'import_rows_set', true),
  ('import_rows', 'update', 'import_sweep', true),
  ('import_rows', 'update', 'import_validate_request', true),
  ('import_rows', 'delete', 'purge_rows', false),
  ('instance_admins', 'select', 'api_log_instance_read', false),
  ('instance_admins', 'select', 'feature_flag_override_set', false),
  ('instance_admins', 'select', 'instance_admin', false),
  ('instance_admins', 'select', 'instance_admin_check', false),
  ('instance_admins', 'select', 'instance_setting_set', false),
  ('instance_admins', 'select', 'instance_settings_read', false),
  ('instance_settings', 'select', 'instance_notice_read', false),
  ('instance_settings', 'select', 'instance_notice_set', false),
  ('instance_settings', 'insert', 'instance_notice_set', false),
  ('instance_settings', 'update', 'instance_notice_set', true),
  ('instance_settings', 'delete', 'instance_notice_set', false),
  ('instance_admins', 'select', 'signup_gate', false),
  ('instance_admins', 'select', 'signup_open', false),
  ('instance_admins', 'select', 'social_provider_set', false),
  ('instance_admins', 'select', 'social_secret_generation', false),
  ('instance_settings', 'select', 'instance_setting_set', false),
  ('instance_settings', 'select', 'instance_settings_read', false),
  ('instance_settings', 'select', 'instance_settings_reseal_batch', false),
  ('instance_settings', 'select', 'instance_settings_reseal_write', false),
  ('instance_settings', 'select', 'job_note_read', false),
  ('instance_settings', 'select', 'job_note_write', false),
  ('instance_settings', 'select', 'sealed_key_ids', false),
  ('instance_settings', 'select', 'signup_gate', false),
  ('instance_settings', 'select', 'signup_open', false),
  ('instance_settings', 'select', 'social_provider_set', false),
  ('instance_settings', 'select', 'social_providers_runtime', false),
  ('instance_settings', 'select', 'social_secret_generation', false),
  ('instance_settings', 'insert', 'instance_setting_set', false),
  ('instance_settings', 'insert', 'job_note_write', false),
  ('instance_settings', 'insert', 'social_provider_set', false),
  ('instance_settings', 'update', 'instance_setting_set', true),
  ('instance_settings', 'update', 'instance_settings_reseal_write', true),
  ('instance_settings', 'update', 'job_note_write', true),
  ('instance_settings', 'update', 'social_provider_set', true),
  ('instance_settings', 'update', 'social_secret_generation', true),
  ('instance_settings', 'delete', 'instance_setting_set', false),
  ('instance_settings', 'delete', 'social_provider_set', false),
  ('invitations', 'select', 'erasure_apply', false),
  ('invitations', 'select', 'export_run', false),
  ('invitations', 'select', 'invitation_accept', false),
  ('invitations', 'select', 'invitation_create', false),
  ('invitations', 'select', 'invitation_peek', false),
  ('invitations', 'select', 'my_invitations', false),
  ('organization_invitations', 'select', 'my_invitations', false),
  ('organization_members', 'select', 'my_invitations', false),
  ('organizations', 'select', 'my_invitations', false),
  ('roles', 'select', 'my_invitations', false),
  ('workspace_members', 'select', 'my_invitations', false),
  ('workspaces', 'select', 'my_invitations', false),
  ('invitations', 'select', 'invitation_revoke', false),
  ('invitations', 'select', 'purge_expired', false),
  ('invitations', 'select', 'purge_rows', false),
  ('invitations', 'select', 'role_archive', false),
  ('invitations', 'select', 'signup_gate', false),
  ('invitations', 'insert', 'invitation_create', false),
  ('invitations', 'update', 'invitation_accept', true),
  ('invitations', 'update', 'invitation_create', true),
  ('invitations', 'update', 'invitation_revoke', true),
  ('invitations', 'delete', 'erasure_apply', false),
  ('invitations', 'delete', 'purge_expired', false),
  ('invitations', 'delete', 'purge_rows', false),
  ('labels', 'select', 'commit_import', false),
  ('labels', 'select', 'export_run', false),
  ('labels', 'select', 'label_delete', false),
  ('labels', 'select', 'label_save', false),
  ('labels', 'select', 'post_labels_set', false),
  ('labels', 'select', 'purge_rows', false),
  ('labels', 'select', 'template_save', false),
  ('labels', 'insert', 'label_save', false),
  ('labels', 'update', 'commit_import', true),
  ('labels', 'update', 'label_save', true),
  ('labels', 'update', 'post_labels_set', true),
  ('labels', 'delete', 'label_delete', false),
  ('labels', 'delete', 'purge_rows', false),
  ('ledger_transitions', 'select', 'ledger_guard', false),
  ('ledger_transitions', 'select', 'operation_transition', false),
  ('link_shortener_configs', 'select', 'export_run', false),
  ('link_shortener_configs', 'select', 'link_shortener_config_delete', false),
  ('link_shortener_configs', 'select', 'link_shortener_config_put', false),
  ('link_shortener_configs', 'select', 'link_shortener_configs_reseal_batch', false),
  ('link_shortener_configs', 'select', 'link_shortener_configs_reseal_write', false),
  ('link_shortener_configs', 'select', 'link_shortener_key_open', false),
  ('link_shortener_configs', 'select', 'purge_rows', false),
  ('link_shortener_configs', 'select', 'sealed_key_ids', false),
  ('link_shortener_configs', 'insert', 'link_shortener_config_put', false),
  ('link_shortener_configs', 'update', 'link_shortener_config_delete', true),
  ('link_shortener_configs', 'update', 'link_shortener_config_put', true),
  ('link_shortener_configs', 'update', 'link_shortener_configs_reseal_write', true),
  ('link_shortener_configs', 'delete', 'link_shortener_config_delete', false),
  ('link_shortener_configs', 'delete', 'purge_rows', false),
  ('media_assets', 'select', 'admit_due_targets', false),
  ('media_assets', 'select', 'evergreen_pool_preview', false),
  ('media_assets', 'select', 'evergreen_pools_page', false),
  ('media_assets', 'select', 'export_run', false),
  ('media_assets', 'select', 'import_media_mark', false),
  ('media_assets', 'select', 'import_media_register', false),
  ('media_assets', 'select', 'import_row_edit', false),
  ('media_assets', 'select', 'mail_branding', false),
  ('media_assets', 'select', 'media_advance', false),
  ('media_assets', 'select', 'media_delete', false),
  ('media_assets', 'select', 'media_derivative_put', false),
  ('media_assets', 'select', 'media_fit_queue', false),
  ('media_assets', 'select', 'media_gc_candidates', false),
  ('media_assets', 'select', 'media_gc_take', false),
  ('media_assets', 'select', 'media_mark_unreferenced', false),
  ('media_assets', 'select', 'media_mark_uploaded', false),
  ('media_assets', 'select', 'media_object_removed', false),
  ('media_assets', 'select', 'media_register', false),
  ('media_assets', 'select', 'media_set_metadata', false),
  ('media_assets', 'select', 'media_set_multipart', false),
  ('media_assets', 'select', 'media_upload_link_set', false),
  ('media_assets', 'select', 'media_upload_link_take', false),
  ('media_assets', 'select', 'notice_candidates', false),
  ('media_assets', 'select', 'operation_media_lock', false),
  ('media_assets', 'select', 'operation_media_pin', false),
  ('media_assets', 'select', 'organization_branding_save', false),
  ('media_assets', 'select', 'portal_session', false),
  ('media_assets', 'select', 'post_apply_draft', false),
  ('media_assets', 'select', 'post_media_guard', false),
  ('media_assets', 'select', 'recurrence_expand_apply', false),
  ('media_assets', 'select', 'recurrence_save', false),
  ('media_assets', 'select', 'purge_rows', false),
  ('media_assets', 'select', 'share_branding', false),
  ('media_assets', 'select', 'share_session', false),
  ('media_assets', 'select', 'workspace_avatar_set', false),
  ('media_assets', 'select', 'workspace_branding_save', false),
  ('media_assets', 'insert', 'import_media_register', false),
  ('media_assets', 'insert', 'media_register', false),
  ('media_assets', 'update', 'admit_due_targets', true),
  ('media_assets', 'update', 'import_media_mark', true),
  ('media_assets', 'update', 'media_advance', true),
  ('media_assets', 'update', 'media_delete', true),
  ('media_assets', 'update', 'media_derivative_put', true),
  ('media_assets', 'update', 'media_gc_take', true),
  ('media_assets', 'update', 'media_mark_unreferenced', true),
  ('media_assets', 'update', 'media_mark_uploaded', true),
  ('media_assets', 'update', 'media_object_removed', true),
  ('media_assets', 'update', 'media_set_metadata', true),
  ('media_assets', 'update', 'media_set_multipart', true),
  ('media_assets', 'update', 'operation_media_lock', true),
  ('media_assets', 'update', 'organization_branding_save', false),
  ('media_assets', 'update', 'post_apply_draft', true),
  ('media_assets', 'update', 'post_media_guard', true),
  ('media_assets', 'update', 'workspace_avatar_set', true),
  ('media_assets', 'update', 'workspace_branding_save', false),
  ('media_assets', 'delete', 'purge_rows', false),
  ('media_derivatives', 'select', 'admit_due_targets', false),
  ('media_derivatives', 'select', 'mail_branding', false),
  ('media_derivatives', 'select', 'media_derivative_put', false),
  ('media_derivatives', 'select', 'media_gc_take', false),
  ('media_derivatives', 'select', 'notice_candidates', false),
  ('media_derivatives', 'select', 'operation_media_lock', false),
  ('media_derivatives', 'select', 'operation_media_pin', false),
  ('media_derivatives', 'select', 'organization_branding_save', false),
  ('media_derivatives', 'select', 'portal_session', false),
  ('media_derivatives', 'select', 'purge_rows', false),
  ('media_derivatives', 'select', 'share_branding', false),
  ('media_derivatives', 'select', 'share_session', false),
  ('media_derivatives', 'select', 'workspace_branding_save', false),
  ('media_derivatives', 'select', 'media_fit_queue', false),
  ('media_derivatives', 'insert', 'media_derivative_put', false),
  ('media_derivatives', 'insert', 'media_fit_queue', false),
  ('media_derivatives', 'update', 'media_derivative_put', true),
  ('media_derivatives', 'update', 'media_fit_queue', true),
  ('media_derivatives', 'delete', 'purge_rows', false),
  ('media_uploads', 'select', 'import_media_mark', false),
  ('media_uploads', 'select', 'import_media_register', false),
  ('media_uploads', 'select', 'media_mark_uploaded', false),
  ('media_uploads', 'select', 'media_set_multipart', false),
  ('media_uploads', 'select', 'media_upload_link_take', false),
  ('media_upload_links', 'insert', 'media_upload_link_set', false),
  ('media_upload_links', 'select', 'media_upload_link_take', false),
  ('media_upload_links', 'update', 'media_upload_link_take', true),
  ('media_upload_links', 'delete', 'purge_expired', false),
  ('media_upload_links', 'delete', 'purge_rows', false),
  ('media_upload_links', 'select', 'purge_expired', false),
  ('media_upload_links', 'select', 'purge_rows', false),
  ('media_uploads', 'select', 'purge_expired', false),
  ('media_uploads', 'select', 'purge_rows', false),
  ('media_uploads', 'insert', 'import_media_register', false),
  ('media_uploads', 'insert', 'media_register', false),
  ('media_uploads', 'update', 'import_media_mark', true),
  ('media_uploads', 'update', 'media_mark_uploaded', true),
  ('media_uploads', 'update', 'media_set_multipart', true),
  ('media_uploads', 'delete', 'purge_expired', false),
  ('media_uploads', 'delete', 'purge_rows', false),
  ('mention_cache', 'select', 'mention_cache_put', false),
  ('mention_cache', 'select', 'purge_expired', false),
  ('mention_cache', 'select', 'purge_rows', false),
  ('mention_cache', 'insert', 'mention_cache_put', false),
  ('mention_cache', 'update', 'mention_cache_put', true),
  ('mention_cache', 'delete', 'purge_expired', false),
  ('mention_cache', 'delete', 'purge_rows', false),
  ('notification_deliveries', 'select', 'notice_create', false),
  ('notification_deliveries', 'select', 'notification_delivery_claim', false),
  ('notification_deliveries', 'select', 'notification_delivery_mark', false),
  ('notification_deliveries', 'select', 'notification_fan_out', false),
  ('notification_deliveries', 'select', 'purge_expired', false),
  ('notification_deliveries', 'select', 'purge_rows', false),
  ('notification_deliveries', 'insert', 'notice_create', false),
  ('notification_deliveries', 'insert', 'notification_fan_out', false),
  ('notification_deliveries', 'update', 'notification_delivery_claim', true),
  ('notification_deliveries', 'update', 'notification_delivery_mark', true),
  ('notification_deliveries', 'delete', 'purge_expired', false),
  ('notification_deliveries', 'delete', 'purge_rows', false),
  ('notification_kind_groups', 'select', 'digest_claim', false),
  ('notification_kind_groups', 'select', 'digest_due', false),
  ('notification_kind_groups', 'select', 'notice_create', false),
  ('notification_kind_groups', 'select', 'notification_delivery_claim', false),
  ('notification_kind_groups', 'select', 'notification_fan_out', false),
  ('notification_kind_groups', 'select', 'notification_preferences_read', false),
  ('notification_preferences', 'select', 'digest_claim', false),
  ('notification_preferences', 'select', 'digest_due', false),
  ('notification_preferences', 'select', 'export_run', false),
  ('notification_preferences', 'select', 'notice_create', false),
  ('notification_preferences', 'select', 'notification_fan_out', false),
  ('notification_preferences', 'select', 'notification_preference_set', false),
  ('notification_preferences', 'select', 'notification_preferences_read', false),
  ('notification_preferences', 'select', 'purge_rows', false),
  ('notification_preferences', 'insert', 'notification_preference_set', false),
  ('notification_preferences', 'update', 'notification_preference_set', true),
  ('notification_preferences', 'delete', 'purge_rows', false),
  ('notification_targets', 'select', 'export_run', false),
  ('notification_targets', 'select', 'notice_create', false),
  ('notification_targets', 'select', 'notification_delivery_claim', false),
  ('notification_targets', 'select', 'notification_delivery_mark', false),
  ('notification_targets', 'select', 'notification_fan_out', false),
  ('notification_targets', 'select', 'notification_target_delete', false),
  ('notification_targets', 'select', 'notification_target_open', false),
  ('notification_targets', 'select', 'notification_target_save', false),
  ('notification_targets', 'select', 'notification_targets_reseal_batch', false),
  ('notification_targets', 'select', 'notification_targets_reseal_write', false),
  ('notification_targets', 'select', 'purge_rows', false),
  ('notification_targets', 'select', 'sealed_key_ids', false),
  ('notification_targets', 'insert', 'notification_target_save', false),
  ('notification_targets', 'update', 'notification_delivery_mark', true),
  ('notification_targets', 'update', 'notification_target_save', true),
  ('notification_targets', 'update', 'notification_targets_reseal_write', true),
  ('notification_targets', 'delete', 'notification_target_delete', false),
  ('notification_targets', 'delete', 'purge_rows', false),
  ('notifications', 'select', 'digest_claim', false),
  ('notifications', 'select', 'notice_candidates', false),
  ('notifications', 'select', 'notice_create', false),
  ('notifications', 'select', 'notification_events_after', false),
  ('notifications', 'select', 'notification_events_since', false),
  ('notifications', 'select', 'notification_fan_out', false),
  ('notifications', 'select', 'notification_mark_read', false),
  ('notifications', 'select', 'purge_expired', false),
  ('notifications', 'select', 'purge_rows', false),
  ('notifications', 'insert', 'notice_create', false),
  ('notifications', 'insert', 'notification_fan_out', false),
  ('notifications', 'update', 'notification_mark_read', true),
  ('notifications', 'delete', 'purge_expired', false),
  ('notifications', 'delete', 'purge_rows', false),
  ('oauth_flows', 'select', 'connect_link', false),
  ('oauth_flows', 'select', 'oauth_flow_take', false),
  ('oauth_flows', 'select', 'purge_expired', false),
  ('oauth_flows', 'select', 'purge_rows', false),
  ('oauth_flows', 'select', 'sealed_key_ids', false),
  ('oauth_flows', 'insert', 'connect_link', false),
  ('oauth_flows', 'insert', 'oauth_flow_put', false),
  ('oauth_flows', 'update', 'connect_link', true),
  ('oauth_flows', 'update', 'oauth_flow_take', true),
  ('oauth_flows', 'delete', 'purge_expired', false),
  ('oauth_flows', 'delete', 'purge_rows', false),
  ('operation_attempts', 'select', 'ledger_guard', false),
  ('operation_attempts', 'select', 'operation_attempt_finish', false),
  ('operation_attempts', 'select', 'operation_attempt_start', false),
  ('operation_attempts', 'select', 'purge_expired', false),
  ('operation_attempts', 'select', 'purge_rows', false),
  ('operation_attempts', 'select', 'operation_usage', false),
  ('operation_attempts', 'select', 'record_evidence', false),
  ('operation_attempts', 'select', 'resolve_operation', false),
  ('operation_attempts', 'insert', 'operation_attempt_start', false),
  ('operation_attempts', 'update', 'operation_attempt_finish', true),
  ('operation_attempts', 'delete', 'purge_expired', false),
  ('operation_attempts', 'delete', 'purge_rows', false),
  ('operation_evidence', 'select', 'activation_metrics', false),
  ('operation_evidence', 'select', 'confirmation_candidate', false),
  ('operation_evidence', 'select', 'confirming_operations', false),
  ('operation_evidence', 'select', 'export_run', false),
  ('operation_evidence', 'select', 'first_post_confirmed', false),
  ('operation_evidence', 'select', 'ledger_guard', false),
  ('operation_evidence', 'select', 'operation_rollup', false),
  ('operation_evidence', 'select', 'purge_rows', false),
  ('operation_evidence', 'select', 'resolve_operation', false),
  ('operation_evidence', 'insert', 'operation_transition', false),
  ('operation_evidence', 'insert', 'record_evidence', false),
  ('operation_evidence', 'select', 'record_evidence', false),
  ('operation_evidence', 'insert', 'resolve_operation', false),
  ('operation_evidence', 'delete', 'purge_rows', false),
  ('operation_media', 'select', 'media_delete', false),
  ('operation_media', 'select', 'media_gc_candidates', false),
  ('operation_media', 'select', 'media_gc_take', false),
  ('operation_media', 'select', 'media_mark_unreferenced', false),
  ('operation_media', 'select', 'purge_rows', false),
  ('operation_media', 'insert', 'admit_due_targets', false),
  ('operation_media', 'insert', 'operation_media_pin', false),
  ('operation_media', 'delete', 'purge_rows', false),
  ('operation_resolutions', 'select', 'purge_rows', false),
  ('operation_resolutions', 'insert', 'resolve_operation', false),
  ('operation_resolutions', 'delete', 'purge_rows', false),
  ('operations', 'select', 'activation_metrics', false),
  ('operations', 'select', 'admit_due_targets', false),
  ('operations', 'select', 'approval_core', false),
  ('operations', 'select', 'calendar_events_after', false),
  ('operations', 'select', 'calendar_events_since', false),
  ('operations', 'select', 'channel_disconnect', false),
  ('operations', 'select', 'claim_operations', false),
  ('operations', 'select', 'claim_polls', false),
  ('operations', 'select', 'claim_reconciles', false),
  ('operations', 'select', 'confirmation_candidate', false),
  ('operations', 'select', 'confirming_operations', false),
  ('operations', 'select', 'export_run', false),
  ('operations', 'select', 'first_post_confirmed', false),
  ('operations', 'select', 'instance_admin', false),
  ('operations', 'select', 'ledger_guard', false),
  ('operations', 'select', 'ledger_heartbeat', false),
  ('operations', 'select', 'ledger_prelock', false),
  ('operations', 'select', 'ledger_state_counts', false),
  ('operations', 'select', 'media_delete', false),
  ('operations', 'select', 'media_gc_candidates', false),
  ('operations', 'select', 'media_gc_take', false),
  ('operations', 'select', 'media_mark_unreferenced', false),
  ('operations', 'select', 'notice_candidates', false),
  ('operations', 'select', 'notice_escalation_advance', false),
  ('operations', 'select', 'notice_recipients', false),
  ('operations', 'select', 'notification_fan_out', false),
  ('operations', 'select', 'operation_attempt_finish', false),
  ('operations', 'select', 'operation_attempt_start', false),
  ('operations', 'select', 'operation_cancel', false),
  ('operations', 'select', 'operation_line_place', false),
  ('operations', 'select', 'operation_media_lock', false),
  ('operations', 'select', 'operation_media_pin', false),
  ('operations', 'select', 'operation_record_progress', false),
  ('operations', 'select', 'operation_rollup', false),
  ('operations', 'select', 'operation_transition', false),
  ('operations', 'select', 'portal_session', false),
  ('operations', 'select', 'post_autosave', false),
  ('operations', 'select', 'post_delete', false),
  ('operations', 'select', 'post_edit', false),
  ('operations', 'select', 'post_reschedule', false),
  ('operations', 'select', 'post_restore', false),
  ('operations', 'select', 'post_save', false),
  ('operations', 'select', 'post_schedule', false),
  ('operations', 'select', 'post_unschedule', false),
  ('operations', 'select', 'purge_expired', false),
  ('operations', 'select', 'purge_rows', false),
  ('operations', 'select', 'record_evidence', false),
  ('operations', 'select', 'recurrence_delete', false),
  ('operations', 'select', 'recurrence_pause', false),
  ('operations', 'select', 'recurrence_save', false),
  ('operations', 'select', 'resolve_operation', false),
  ('operations', 'select', 'share_session', false),
  ('operations', 'select', 'sweep_blocked_moves', false),
  ('operations', 'select', 'sweep_due_moves', false),
  ('operation_attempts', 'select', 'sweep_due_moves', false),
  ('operations', 'select', 'sweep_expired_leases', false),
  ('operations', 'select', 'zone_recompute_apply', false),
  ('operations', 'insert', 'admit_due_targets', false),
  ('operations', 'insert', 'operation_insert', false),
  ('operations', 'update', 'channel_disconnect', true),
  ('operations', 'update', 'claim_operations', true),
  ('operations', 'update', 'claim_polls', true),
  ('operations', 'update', 'claim_reconciles', true),
  ('operations', 'update', 'ledger_heartbeat', true),
  ('operations', 'update', 'ledger_prelock', true),
  ('operations', 'update', 'notice_escalation_advance', true),
  ('operations', 'update', 'operation_attempt_start', true),
  ('operations', 'update', 'operation_cancel', true),
  ('operations', 'update', 'operation_line_place', true),
  ('operations', 'update', 'operation_record_progress', true),
  ('operations', 'update', 'operation_transition', true),
  ('operations', 'update', 'post_reschedule', true),
  ('operations', 'update', 'purge_rows', true),
  ('operations', 'update', 'record_evidence', true),
  ('operations', 'update', 'resolve_operation', true),
  ('operations', 'update', 'sweep_blocked_moves', true),
  ('operations', 'update', 'sweep_due_moves', true),
  ('operations', 'update', 'sweep_expired_leases', true),
  ('operations', 'delete', 'purge_rows', false),
  ('organization_branding', 'select', 'mail_branding', false),
  ('organization_branding', 'select', 'mail_sender_refused', false),
  ('organization_branding', 'select', 'media_delete', false),
  ('organization_branding', 'select', 'media_gc_candidates', false),
  ('organization_branding', 'select', 'media_gc_take', false),
  ('organization_branding', 'select', 'media_mark_unreferenced', false),
  ('organization_branding', 'select', 'organization_branding_save', false),
  ('organization_branding', 'select', 'organization_sender_mark', false),
  ('organization_branding', 'select', 'organization_sender_open', false),
  ('organization_branding', 'select', 'portal_session', false),
  ('organization_branding', 'select', 'purge_rows', false),
  ('organization_branding', 'select', 'share_branding', false),
  ('organization_branding', 'insert', 'organization_branding_save', false),
  ('organization_branding', 'update', 'mail_sender_refused', true),
  ('organization_branding', 'update', 'organization_branding_save', true),
  ('organization_branding', 'update', 'organization_sender_mark', true),
  ('organization_branding', 'delete', 'purge_rows', false),
  ('organization_invitations', 'select', 'erasure_apply', false),
  ('organization_invitations', 'select', 'invitation_peek', false),
  ('organization_invitations', 'select', 'organization_invitation_accept', false),
  ('organization_invitations', 'select', 'organization_invitation_create', false),
  ('organization_invitations', 'select', 'organization_invitation_list', false),
  ('organization_invitations', 'select', 'organization_invitation_reissue', false),
  ('organization_invitations', 'select', 'organization_invitation_revoke', false),
  ('organization_invitations', 'select', 'purge_expired', false),
  ('organization_invitations', 'select', 'purge_rows', false),
  ('organization_invitations', 'select', 'signup_gate', false),
  ('organization_invitations', 'insert', 'organization_invitation_create', false),
  ('organization_invitations', 'update', 'organization_invitation_accept', true),
  ('organization_invitations', 'update', 'organization_invitation_create', true),
  ('organization_invitations', 'update', 'organization_invitation_revoke', true),
  ('organization_invitations', 'delete', 'erasure_apply', false),
  ('organization_invitations', 'delete', 'purge_expired', false),
  ('organization_invitations', 'delete', 'purge_rows', false),
  ('organization_key_salts', 'select', 'organization_salt_ensure', false),
  ('organization_key_salts', 'select', 'purge_rows', false),
  ('organization_key_salts', 'select', 'sso_provider_open', false),
  ('organization_key_salts', 'select', 'sso_providers_reseal_batch', false),
  ('organization_key_salts', 'select', 'sso_session_tokens_reseal_batch', false),
  ('organization_key_salts', 'select', 'sso_sweep_claim', false),
  ('organization_key_salts', 'insert', 'organization_salt_ensure', false),
  ('organization_key_salts', 'delete', 'purge_rows', false),
  ('organization_members', 'select', 'allocate_queue_slot', false),
  ('organization_members', 'select', 'api_rank', false),
  ('organization_members', 'select', 'approval_core', false),
  ('organization_members', 'select', 'approval_policy_deactivate', false),
  ('organization_members', 'select', 'approval_policy_save', false),
  ('organization_members', 'select', 'audit_export_claim', false),
  ('organization_members', 'select', 'audit_export_request', false),
  ('organization_members', 'select', 'audit_org_log', false),
  ('organization_members', 'select', 'audit_retention_floor_get', false),
  ('organization_members', 'select', 'audit_retention_floor_set', false),
  ('organization_members', 'select', 'audit_retention_set', false),
  ('organization_members', 'select', 'campaign_archive', false),
  ('organization_members', 'select', 'campaign_save', false),
  ('organization_members', 'select', 'channel_check_begin', false),
  ('organization_members', 'select', 'channel_connect', false),
  ('organization_members', 'select', 'channel_disable', false),
  ('organization_members', 'select', 'channel_disconnect', false),
  ('organization_members', 'select', 'channel_enable', false),
  ('organization_members', 'select', 'channel_defaults_set', false),
  ('organization_members', 'select', 'channel_rename', false),
  ('organization_members', 'select', 'channel_health_record', false),
  ('organization_members', 'select', 'comment_create', false),
  ('organization_members', 'select', 'comment_resolve', false),
  ('organization_members', 'select', 'comment_visibility', false),
  ('organization_members', 'select', 'commit_import', false),
  ('organization_members', 'select', 'confirm_linked_channel', false),
  ('organization_members', 'select', 'confirming_operations', false),
  ('organization_members', 'select', 'connect_challenge_put', false),
  ('organization_members', 'select', 'connect_challenge_renew', false),
  ('organization_members', 'select', 'connect_challenge_status', false),
  ('organization_members', 'select', 'connect_challenge_take', false),
  ('organization_members', 'select', 'connect_link', false),
  ('organization_members', 'select', 'credential_destroy', false),
  ('organization_members', 'select', 'credential_open', false),
  ('organization_members', 'select', 'credential_open_revoking', false),
  ('organization_members', 'select', 'credential_put', false),
  ('organization_members', 'select', 'credential_refresh_begin', false),
  ('organization_members', 'select', 'credential_refresh_commit', false),
  ('organization_members', 'select', 'credential_refresh_fail', false),
  ('organization_members', 'select', 'deletion_request', false),
  ('organization_members', 'select', 'erasure_apply', false),
  ('organization_members', 'select', 'erasure_request', false),
  ('organization_members', 'select', 'evergreen_fill_apply', false),
  ('organization_members', 'select', 'evergreen_item_add', false),
  ('organization_members', 'select', 'evergreen_item_remove', false),
  ('organization_members', 'select', 'evergreen_pool_delete', false),
  ('organization_members', 'select', 'evergreen_pool_preview', false),
  ('organization_members', 'select', 'evergreen_pool_save', false),
  ('organization_members', 'select', 'evergreen_pools_page', false),
  ('organization_members', 'select', 'export_request', false),
  ('organization_members', 'select', 'export_run', false),
  ('organization_members', 'select', 'first_post_confirmed', false),
  ('organization_members', 'select', 'hashtag_group_delete', false),
  ('organization_members', 'select', 'hashtag_group_save', false),
  ('organization_members', 'select', 'idea_delete', false),
  ('organization_members', 'select', 'idea_link', false),
  ('organization_members', 'select', 'idea_save', false),
  ('organization_members', 'select', 'import_cancel', false),
  ('organization_members', 'select', 'import_commit_request', false),
  ('organization_members', 'select', 'import_fetch_begin', false),
  ('organization_members', 'select', 'import_media_register', false),
  ('organization_members', 'select', 'import_row_edit', false),
  ('organization_members', 'select', 'import_rows_set', false),
  ('organization_members', 'select', 'import_stage', false),
  ('organization_members', 'select', 'import_validate_request', false),
  ('organization_members', 'select', 'instance_app_get', false),
  ('organization_members', 'select', 'instance_app_put', false),
  ('organization_members', 'select', 'invitation_accept', false),
  ('organization_members', 'select', 'invitation_peek', false),
  ('organization_members', 'select', 'invitation_create', false),
  ('organization_members', 'select', 'invitation_revoke', false),
  ('organization_members', 'select', 'label_delete', false),
  ('organization_members', 'select', 'label_save', false),
  ('organization_members', 'select', 'link_shortener_config_delete', false),
  ('organization_members', 'select', 'link_shortener_config_put', false),
  ('organization_members', 'select', 'link_shortener_key_open', false),
  ('organization_members', 'select', 'media_advance', false),
  ('organization_members', 'select', 'media_delete', false),
  ('organization_members', 'select', 'media_derivative_put', false),
  ('organization_members', 'select', 'media_mark_uploaded', false),
  ('organization_members', 'select', 'media_object_removed', false),
  ('organization_members', 'select', 'media_register', false),
  ('organization_members', 'select', 'media_set_metadata', false),
  ('organization_members', 'select', 'media_set_multipart', false),
  ('organization_members', 'select', 'member_remove', false),
  ('organization_members', 'select', 'member_needs_approval_set', false),
  ('organization_members', 'select', 'member_role_set', false),
  ('organization_members', 'select', 'mention_cache_put', false),
  ('organization_members', 'select', 'my_organizations', false),
  ('organization_members', 'select', 'notice_create', false),
  ('organization_members', 'select', 'notice_recipients', false),
  ('organization_members', 'select', 'notification_delivery_claim', false),
  ('organization_members', 'select', 'notification_delivery_mark', false),
  ('organization_members', 'select', 'notification_fan_out', false),
  ('organization_members', 'select', 'notification_target_delete', false),
  ('organization_members', 'select', 'notification_target_open', false),
  ('organization_members', 'select', 'notification_target_save', false),
  ('organization_members', 'select', 'oauth_flow_put', false),
  ('organization_members', 'select', 'oauth_flow_take', false),
  ('organization_members', 'select', 'operation_cancel', false),
  ('organization_members', 'select', 'operation_transition', false),
  ('organization_members', 'select', 'organization_branding_save', false),
  ('organization_members', 'select', 'organization_create', false),
  ('organization_members', 'select', 'organization_invitation_accept', false),
  ('organization_members', 'select', 'organization_invitation_create', false),
  ('organization_members', 'select', 'organization_invitation_list', false),
  ('organization_members', 'select', 'organization_invitation_revoke', false),
  ('organization_members', 'select', 'organization_member_list', false),
  ('organization_members', 'select', 'organization_member_remove', false),
  ('organization_members', 'select', 'organization_owner_guard', false),
  ('organization_members', 'select', 'organization_salt_ensure', false),
  ('organization_members', 'select', 'organization_sender_mark', false),
  ('organization_members', 'select', 'organization_sender_open', false),
  ('organization_members', 'select', 'pause_queue', false),
  ('organization_members', 'select', 'personal_organizations', false),
  ('organization_members', 'select', 'portal_contact_add', false),
  ('organization_members', 'select', 'portal_grant_admin', false),
  ('organization_members', 'select', 'post_autosave', false),
  ('organization_members', 'select', 'post_campaign_set', false),
  ('organization_members', 'select', 'post_create', false),
  ('organization_members', 'select', 'post_delete', false),
  ('organization_members', 'select', 'post_edit', false),
  ('organization_members', 'select', 'post_labels_set', false),
  ('organization_members', 'select', 'post_reschedule', false),
  ('organization_members', 'select', 'post_restore', false),
  ('organization_members', 'select', 'post_save', false),
  ('organization_members', 'select', 'post_schedule', false),
  ('organization_members', 'select', 'post_unschedule', false),
  ('organization_members', 'select', 'provider_app_ensure', false),
  ('organization_members', 'select', 'purge_expired', false),
  ('organization_members', 'select', 'purge_rows', false),
  ('organization_members', 'select', 'queue_delete', false),
  ('organization_members', 'select', 'queue_save', false),
  ('organization_members', 'select', 'record_evidence', false),
  ('organization_members', 'select', 'record_feed_items', false),
  ('organization_members', 'select', 'recurrence_delete', false),
  ('organization_members', 'select', 'recurrence_expand_apply', false),
  ('organization_members', 'select', 'recurrence_pause', false),
  ('organization_members', 'select', 'recurrence_resume', false),
  ('organization_members', 'select', 'recurrence_save', false),
  ('organization_members', 'select', 'resolve_operation', false),
  ('organization_members', 'select', 'resolve_workspace_access', false),
  ('organization_members', 'select', 'resume_queue', false),
  ('organization_members', 'select', 'role_archive', false),
  ('organization_members', 'select', 'role_create', false),
  ('organization_members', 'select', 'role_update', false),
  ('organization_members', 'select', 'rss_feed_delete', false),
  ('organization_members', 'select', 'rss_feed_pause', false),
  ('organization_members', 'select', 'rss_feed_resume', false),
  ('organization_members', 'select', 'rss_feed_save', false),
  ('organization_members', 'select', 'share_admin', false),
  ('organization_members', 'select', 'short_link_record', false),
  ('organization_members', 'select', 'snippet_delete', false),
  ('organization_members', 'select', 'snippet_save', false),
  ('organization_members', 'select', 'sso_break_glass_set', false),
  ('organization_members', 'select', 'sso_break_glass_used', false),
  ('organization_members', 'select', 'sso_config', false),
  ('organization_members', 'select', 'sso_domain_add', false),
  ('organization_members', 'select', 'sso_domain_mark_verified', false),
  ('organization_members', 'select', 'sso_domain_open', false),
  ('organization_members', 'select', 'sso_domain_reverify_fail', false),
  ('organization_members', 'select', 'sso_enforced', false),
  ('organization_members', 'select', 'sso_enforcement_set', false),
  ('organization_members', 'select', 'sso_identity_decide', false),
  ('organization_members', 'select', 'sso_last_break_glass', false),
  ('organization_members', 'select', 'sso_mapping_set', false),
  ('organization_members', 'select', 'sso_membership_apply', false),
  ('organization_members', 'select', 'sso_provider_save', false),
  ('organization_members', 'select', 'sso_session_hours_set', false),
  ('organization_members', 'select', 'template_delete', false),
  ('organization_members', 'select', 'template_save', false),
  ('organization_members', 'select', 'user_export_read', false),
  ('organization_members', 'select', 'utm_preset_delete', false),
  ('organization_members', 'select', 'utm_preset_save', false),
  ('organization_members', 'select', 'workspace_archive', false),
  ('organization_members', 'select', 'workspace_avatar_set', false),
  ('organization_members', 'select', 'workspace_branding_save', false),
  ('organization_members', 'select', 'workspace_create', false),
  ('organization_members', 'select', 'workspace_salt_ensure', false),
  ('organization_members', 'select', 'workspace_unarchive', false),
  ('organization_members', 'insert', 'organization_create', false),
  ('organization_members', 'insert', 'organization_invitation_accept', false),
  ('organization_members', 'insert', 'sso_membership_apply', false),
  ('organization_members', 'update', 'sso_break_glass_set', true),
  ('organization_members', 'update', 'sso_membership_apply', true),
  ('organization_members', 'delete', 'erasure_apply', false),
  ('organization_members', 'delete', 'organization_member_remove', false),
  ('organization_members', 'delete', 'purge_rows', false),
  ('organization_sso_domains', 'select', 'invitation_peek', false),
  ('organization_sso_domains', 'select', 'organization_member_remove', false),
  ('organization_sso_domains', 'select', 'purge_rows', false),
  ('organization_sso_domains', 'select', 'sso_break_glass_set', false),
  ('organization_sso_domains', 'select', 'sso_break_glass_used', false),
  ('organization_sso_domains', 'select', 'sso_config', false),
  ('organization_sso_domains', 'select', 'sso_discover', false),
  ('organization_sso_domains', 'select', 'sso_domain_add', false),
  ('organization_sso_domains', 'select', 'sso_domain_mark_verified', false),
  ('organization_sso_domains', 'select', 'sso_domain_open', false),
  ('organization_sso_domains', 'select', 'sso_domain_reverify_due', false),
  ('organization_sso_domains', 'select', 'sso_domain_reverify_fail', false),
  ('organization_sso_domains', 'select', 'sso_domain_reverify_ok', false),
  ('organization_sso_domains', 'select', 'sso_enforced', false),
  ('organization_sso_domains', 'select', 'sso_enforcement_set', false),
  ('organization_sso_domains', 'select', 'sso_identity_decide', false),
  ('organization_sso_domains', 'select', 'sso_last_break_glass', false),
  ('organization_sso_domains', 'select', 'sso_provider_for_domain', false),
  ('organization_sso_domains', 'insert', 'sso_domain_add', false),
  ('organization_sso_domains', 'update', 'sso_domain_mark_verified', true),
  ('organization_sso_domains', 'update', 'sso_domain_reverify_fail', true),
  ('organization_sso_domains', 'update', 'sso_domain_reverify_ok', true),
  ('organization_sso_domains', 'update', 'sso_enforcement_set', true),
  ('organization_sso_domains', 'delete', 'purge_rows', false),
  ('organizations', 'select', 'activation_metrics', false),
  ('organizations', 'select', 'approval_policy_deactivate', false),
  ('organizations', 'select', 'approval_policy_save', false),
  ('organizations', 'select', 'audit_export_claim', false),
  ('organizations', 'select', 'audit_export_request', false),
  ('organizations', 'select', 'audit_org_log', false),
  ('organizations', 'select', 'audit_retention', false),
  ('organizations', 'select', 'audit_retention_floor_get', false),
  ('organizations', 'select', 'audit_retention_floor_set', false),
  ('organizations', 'select', 'audit_retention_set', false),
  ('organizations', 'select', 'channel_disable', false),
  ('organizations', 'select', 'channel_disconnect', false),
  ('organizations', 'select', 'channel_enable', false),
  ('organizations', 'select', 'channel_defaults_set', false),
  ('organizations', 'select', 'channel_rename', false),
  ('organizations', 'select', 'deletion_request', false),
  ('organizations', 'select', 'erasure_apply', false),
  ('organizations', 'select', 'erasure_request', false),
  ('organizations', 'select', 'export_request', false),
  ('organizations', 'select', 'invitation_accept', false),
  ('organizations', 'select', 'invitation_peek', false),
  ('organizations', 'select', 'invitation_create', false),
  ('organizations', 'select', 'invitation_revoke', false),
  ('organizations', 'select', 'member_remove', false),
  ('organizations', 'select', 'member_needs_approval_set', false),
  ('organizations', 'select', 'member_role_set', false),
  ('organizations', 'select', 'my_organizations', false),
  ('organizations', 'select', 'my_workspaces', false),
  ('organizations', 'select', 'organization_branding_save', false),
  ('organizations', 'select', 'organization_create', false),
  ('organizations', 'select', 'organization_invitation_accept', false),
  ('organizations', 'select', 'organization_invitation_create', false),
  ('organizations', 'select', 'organization_invitation_revoke', false),
  ('organizations', 'select', 'organization_member_remove', false),
  ('organizations', 'select', 'organization_owner_guard', false),
  ('organizations', 'select', 'organization_salt_ensure', false),
  ('organizations', 'select', 'organization_sender_mark', false),
  ('organizations', 'select', 'organization_sender_open', false),
  ('organizations', 'select', 'purge_rows', false),
  ('organizations', 'select', 'role_archive', false),
  ('organizations', 'select', 'role_create', false),
  ('organizations', 'select', 'role_update', false),
  ('organizations', 'select', 'sso_break_glass_set', false),
  ('organizations', 'select', 'sso_config', false),
  ('organizations', 'select', 'sso_domain_add', false),
  ('organizations', 'select', 'sso_domain_mark_verified', false),
  ('organizations', 'select', 'sso_domain_open', false),
  ('organizations', 'select', 'sso_enforcement_set', false),
  ('organizations', 'select', 'sso_last_break_glass', false),
  ('organizations', 'select', 'sso_mapping_set', false),
  ('organizations', 'select', 'sso_membership_apply', false),
  ('organizations', 'select', 'sso_provider_save', false),
  ('organizations', 'select', 'sso_session_cap', false),
  ('organizations', 'select', 'sso_session_hours_set', false),
  ('organizations', 'select', 'workspace_archive', false),
  ('organizations', 'select', 'workspace_avatar_set', false),
  ('organizations', 'select', 'workspace_create', false),
  ('organizations', 'select', 'personal_organizations', false),
  ('organizations', 'select', 'workspace_owner_guard', false),
  ('organizations', 'select', 'workspace_unarchive', false),
  ('organizations', 'insert', 'organization_create', false),
  ('organizations', 'update', 'approval_policy_deactivate', true),
  ('organizations', 'update', 'approval_policy_save', true),
  ('organizations', 'update', 'audit_export_request', true),
  ('organizations', 'update', 'audit_retention_floor_set', true),
  ('organizations', 'update', 'audit_retention_set', true),
  ('organizations', 'update', 'channel_disable', true),
  ('organizations', 'update', 'channel_disconnect', true),
  ('organizations', 'update', 'channel_enable', true),
  ('organizations', 'update', 'deletion_request', true),
  ('organizations', 'update', 'erasure_request', true),
  ('organizations', 'update', 'export_request', true),
  ('organizations', 'update', 'invitation_accept', false),
  ('organizations', 'update', 'invitation_create', false),
  ('organizations', 'update', 'invitation_revoke', false),
  ('organizations', 'update', 'member_remove', false),
  ('organizations', 'update', 'member_needs_approval_set', false),
  ('organizations', 'update', 'member_role_set', false),
  ('organizations', 'update', 'organization_branding_save', true),
  ('organizations', 'update', 'organization_invitation_accept', true),
  ('organizations', 'update', 'organization_invitation_create', true),
  ('organizations', 'update', 'organization_invitation_revoke', true),
  ('organizations', 'update', 'organization_member_remove', true),
  ('organizations', 'update', 'organization_salt_ensure', true),
  ('organizations', 'update', 'organization_sender_mark', true),
  ('organizations', 'update', 'organization_sender_open', true),
  ('organizations', 'update', 'purge_rows', true),
  ('organizations', 'update', 'role_archive', true),
  ('organizations', 'update', 'role_create', true),
  ('organizations', 'update', 'role_update', true),
  ('organizations', 'update', 'sso_break_glass_set', true),
  ('organizations', 'update', 'sso_domain_add', true),
  ('organizations', 'update', 'sso_domain_mark_verified', true),
  ('organizations', 'update', 'sso_domain_open', true),
  ('organizations', 'update', 'sso_enforcement_set', true),
  ('organizations', 'update', 'sso_last_break_glass', true),
  ('organizations', 'update', 'sso_mapping_set', true),
  ('organizations', 'update', 'sso_membership_apply', false),
  ('organizations', 'update', 'sso_provider_save', true),
  ('organizations', 'update', 'sso_session_hours_set', true),
  ('organizations', 'update', 'workspace_archive', true),
  ('organizations', 'update', 'workspace_avatar_set', true),
  ('organizations', 'update', 'workspace_create', false),
  ('organizations', 'update', 'workspace_unarchive', true),
  ('organizations', 'delete', 'purge_rows', false),
  ('outbox', 'select', 'calendar_events_after', false),
  ('outbox', 'select', 'calendar_events_since', false),
  ('outbox', 'select', 'confirming_operations', false),
  ('outbox', 'select', 'import_sweep', false),
  ('outbox', 'select', 'outbox_claim', false),
  ('outbox', 'select', 'outbox_fail', false),
  ('outbox', 'select', 'outbox_heartbeat', false),
  ('outbox', 'select', 'outbox_lag', false),
  ('outbox', 'select', 'outbox_mark', false),
  ('outbox', 'select', 'outbox_release', false),
  ('outbox', 'select', 'post_events', false),
  ('outbox', 'select', 'purge_expired', false),
  ('outbox', 'select', 'purge_rows', false),
  ('outbox', 'insert', 'admit_due_targets', false),
  ('outbox', 'insert', 'approval_core', false),
  ('outbox', 'insert', 'audit_export_request', false),
  ('outbox', 'insert', 'channel_connect', false),
  ('outbox', 'insert', 'channel_disable', false),
  ('outbox', 'insert', 'channel_disconnect', false),
  ('outbox', 'insert', 'channel_enable', false),
  ('outbox', 'insert', 'channel_rename', false),
  ('outbox', 'insert', 'channel_revoke_confirmed', false),
  ('outbox', 'insert', 'channels_expire_tokens', false),
  ('outbox', 'insert', 'media_fit_queue', false),
  ('outbox', 'insert', 'confirm_linked_channel', false),
  ('outbox', 'insert', 'connect_link', false),
  ('outbox', 'insert', 'credential_refresh_fail', false),
  ('outbox', 'insert', 'claim_operations', false),
  ('outbox', 'insert', 'claim_reconciles', false),
  ('outbox', 'insert', 'erasure_apply', false),
  ('outbox', 'insert', 'export_request', false),
  ('outbox', 'insert', 'import_commit_request', false),
  ('outbox', 'insert', 'import_fetch_finish', false),
  ('outbox', 'insert', 'import_media_mark', false),
  ('outbox', 'insert', 'import_sweep', false),
  ('outbox', 'insert', 'import_validate_request', false),
  ('outbox', 'insert', 'media_mark_uploaded', false),
  ('outbox', 'insert', 'operation_attempt_start', false),
  ('outbox', 'insert', 'post_events', false),
  ('posts', 'select', 'post_events', false),
  ('operations', 'select', 'operation_event', false),
  ('outbox', 'insert', 'operation_cancel', false),
  ('outbox', 'insert', 'operation_transition', false),
  ('outbox', 'insert', 'organization_member_remove', false),
  ('outbox', 'insert', 'post_delete', false),
  ('outbox', 'insert', 'post_edit', false),
  ('outbox', 'insert', 'post_reschedule', false),
  ('outbox', 'insert', 'purge_rows', false),
  ('outbox', 'insert', 'record_evidence', false),
  ('outbox', 'insert', 'resolve_operation', false),
  ('outbox', 'insert', 'sweep_blocked_moves', false),
  ('outbox', 'insert', 'sweep_due_moves', false),
  ('outbox', 'insert', 'sweep_expired_leases', false),
  ('outbox', 'update', 'outbox_claim', true),
  ('outbox', 'update', 'outbox_fail', true),
  ('outbox', 'update', 'outbox_heartbeat', true),
  ('outbox', 'update', 'outbox_mark', true),
  ('outbox', 'update', 'outbox_release', true),
  ('outbox', 'delete', 'purge_rows', false),
  ('permission_codes', 'select', 'admin_codes', false),
  ('permission_codes', 'select', 'permission_tier', false),
  ('permission_codes', 'select', 'roles_guard', false),
  ('portal_contact_identities', 'select', 'erasure_apply', false),
  ('portal_contact_identities', 'select', 'portal_session', false),
  ('portal_contact_identities', 'select', 'purge_rows', false),
  ('portal_contact_identities', 'insert', 'approval_core', false),
  ('portal_contact_identities', 'delete', 'purge_rows', false),
  ('portal_contacts', 'select', 'approval_core', false),
  ('portal_contacts', 'select', 'approval_policy_save', false),
  ('portal_contacts', 'select', 'erasure_apply', false),
  ('portal_contacts', 'select', 'erasure_request', false),
  ('portal_contacts', 'select', 'export_run', false),
  ('portal_contacts', 'select', 'portal_contact_add', false),
  ('portal_contacts', 'select', 'portal_context', false),
  ('portal_contacts', 'select', 'portal_grant_admin', false),
  ('portal_contacts', 'select', 'portal_open', false),
  ('portal_contacts', 'select', 'portal_session', false),
  ('portal_contacts', 'select', 'purge_rows', false),
  ('portal_contacts', 'insert', 'portal_contact_add', false),
  ('portal_contacts', 'update', 'portal_grant_admin', true),
  ('portal_contacts', 'delete', 'erasure_apply', false),
  ('portal_contacts', 'delete', 'purge_rows', false),
  ('portal_decision_ips', 'select', 'erasure_apply', false),
  ('portal_decision_ips', 'select', 'purge_expired', false),
  ('portal_decision_ips', 'select', 'purge_rows', false),
  ('portal_decision_ips', 'insert', 'portal_session', false),
  ('portal_decision_ips', 'delete', 'erasure_apply', false),
  ('portal_decision_ips', 'delete', 'purge_expired', false),
  ('portal_decision_ips', 'delete', 'purge_rows', false),
  ('portal_grants', 'select', 'approval_core', false),
  ('portal_grants', 'select', 'portal_context', false),
  ('portal_grants', 'select', 'portal_grant_admin', false),
  ('portal_grants', 'select', 'portal_open', false),
  ('portal_grants', 'select', 'portal_session', false),
  ('portal_grants', 'select', 'purge_rows', false),
  ('portal_grants', 'insert', 'portal_grant_admin', false),
  ('portal_grants', 'update', 'portal_grant_admin', true),
  ('portal_grants', 'update', 'portal_open', true),
  ('portal_grants', 'update', 'portal_session', true),
  ('portal_grants', 'delete', 'purge_rows', false),
  ('post_labels', 'select', 'export_run', false),
  ('post_labels', 'select', 'label_delete', false),
  ('post_labels', 'select', 'post_labels_set', false),
  ('post_labels', 'select', 'purge_rows', false),
  ('post_labels', 'insert', 'commit_import', false),
  ('post_labels', 'insert', 'post_labels_set', false),
  ('post_labels', 'delete', 'post_labels_set', false),
  ('post_labels', 'delete', 'purge_rows', false),
  ('post_media', 'select', 'commit_import', false),
  ('post_media', 'select', 'evergreen_fill_apply', false),
  ('post_media', 'select', 'export_run', false),
  ('post_media', 'select', 'media_delete', false),
  ('post_media', 'select', 'media_gc_candidates', false),
  ('post_media', 'select', 'media_gc_take', false),
  ('post_media', 'select', 'media_mark_unreferenced', false),
  ('post_media', 'select', 'post_autosave', false),
  ('post_media', 'select', 'post_create', false),
  ('post_media', 'select', 'post_edit', false),
  ('post_media', 'select', 'post_restore', false),
  ('post_media', 'select', 'post_save', false),
  ('post_media', 'select', 'purge_rows', false),
  ('post_media', 'select', 'record_feed_items', false),
  ('post_media', 'select', 'recurrence_delete', false),
  ('post_media', 'select', 'recurrence_expand_apply', false),
  ('post_media', 'select', 'recurrence_pause', false),
  ('post_media', 'select', 'recurrence_save', false),
  ('post_media', 'insert', 'commit_import', false),
  ('post_media', 'insert', 'evergreen_fill_apply', false),
  ('post_media', 'insert', 'post_autosave', false),
  ('post_media', 'insert', 'post_create', false),
  ('post_media', 'insert', 'post_edit', false),
  ('post_media', 'insert', 'post_restore', false),
  ('post_media', 'insert', 'post_save', false),
  ('post_media', 'insert', 'record_feed_items', false),
  ('post_media', 'insert', 'recurrence_expand_apply', false),
  ('post_media', 'delete', 'commit_import', false),
  ('post_media', 'delete', 'post_autosave', false),
  ('post_media', 'delete', 'post_create', false),
  ('post_media', 'delete', 'post_edit', false),
  ('post_media', 'delete', 'post_restore', false),
  ('post_media', 'delete', 'post_save', false),
  ('post_media', 'delete', 'purge_rows', false),
  ('post_media', 'delete', 'record_feed_items', false),
  ('post_media', 'delete', 'recurrence_delete', false),
  ('post_media', 'delete', 'recurrence_expand_apply', false),
  ('post_media', 'delete', 'recurrence_pause', false),
  ('post_media', 'delete', 'recurrence_save', false),
  ('post_variants', 'select', 'admit_due_targets', false),
  ('post_variants', 'select', 'allocate_queue_slot', false),
  ('post_variants', 'select', 'approval_core', false),
  ('post_variants', 'select', 'approval_policy_deactivate', false),
  ('post_variants', 'select', 'calendar_events_after', false),
  ('post_variants', 'select', 'calendar_events_since', false),
  ('post_variants', 'select', 'channel_disconnect', false),
  ('post_variants', 'select', 'commit_import', false),
  ('post_variants', 'select', 'confirmation_candidate', false),
  ('post_variants', 'select', 'confirming_operations', false),
  ('post_variants', 'select', 'evergreen_fill_apply', false),
  ('post_variants', 'select', 'evergreen_item_add', false),
  ('post_variants', 'select', 'evergreen_pool_preview', false),
  ('post_variants', 'select', 'evergreen_pools_page', false),
  ('post_variants', 'select', 'export_run', false),
  ('post_variants', 'select', 'first_post_confirmed', false),
  ('post_variants', 'select', 'ledger_guard', false),
  ('post_variants', 'select', 'ledger_prelock', false),
  ('post_variants', 'select', 'notice_candidates', false),
  ('post_variants', 'select', 'notice_published_done', false),
  ('post_variants', 'update', 'notice_candidates', true),
  ('post_variants', 'update', 'notice_published_done', true),
  ('post_variants', 'select', 'notice_recipients', false),
  ('post_variants', 'select', 'notification_fan_out', false),
  ('post_variants', 'select', 'operation_cancel', false),
  ('post_variants', 'select', 'operation_insert', false),
  ('post_variants', 'select', 'operation_media_lock', false),
  ('post_variants', 'select', 'operation_media_pin', false),
  ('post_variants', 'select', 'operation_rollup', false),
  ('post_variants', 'select', 'portal_session', false),
  ('post_variants', 'select', 'post_autosave', false),
  ('post_variants', 'select', 'post_create', false),
  ('post_variants', 'select', 'post_delete', false),
  ('post_variants', 'select', 'post_edit', false),
  ('post_variants', 'select', 'post_reschedule', false),
  ('post_variants', 'select', 'post_restore', false),
  ('post_variants', 'select', 'post_save', false),
  ('post_variants', 'select', 'post_schedule', false),
  ('post_variants', 'select', 'post_unschedule', false),
  ('post_variants', 'select', 'purge_expired', false),
  ('post_variants', 'select', 'purge_rows', false),
  ('post_variants', 'select', 'record_evidence', false),
  ('post_variants', 'select', 'record_feed_items', false),
  ('post_variants', 'select', 'recurrence_delete', false),
  ('post_variants', 'select', 'recurrence_expand_apply', false),
  ('post_variants', 'select', 'recurrence_pause', false),
  ('post_variants', 'select', 'recurrence_rules_page', false),
  ('post_variants', 'select', 'recurrence_save', false),
  ('post_variants', 'select', 'resolve_operation', false),
  ('post_variants', 'select', 'share_admin', false),
  ('post_variants', 'select', 'share_session', false),
  ('post_variants', 'select', 'short_link_record', false),
  ('post_variants', 'select', 'sweep_blocked_moves', false),
  ('post_variants', 'select', 'zone_recompute_apply', false),
  ('post_variants', 'select', 'zone_recompute_candidates', false),
  ('post_variants', 'insert', 'commit_import', false),
  ('post_variants', 'insert', 'evergreen_fill_apply', false),
  ('post_variants', 'insert', 'post_autosave', false),
  ('post_variants', 'insert', 'post_create', false),
  ('post_variants', 'insert', 'post_restore', false),
  ('post_variants', 'insert', 'post_save', false),
  ('post_variants', 'insert', 'record_feed_items', false),
  ('post_variants', 'insert', 'recurrence_expand_apply', false),
  ('post_variants', 'update', 'admit_due_targets', true),
  ('post_variants', 'update', 'approval_core', true),
  ('post_variants', 'update', 'channel_disconnect', true),
  ('post_variants', 'update', 'commit_import', true),
  ('post_variants', 'update', 'evergreen_fill_apply', true),
  ('post_variants', 'update', 'ledger_prelock', true),
  ('post_variants', 'update', 'operation_rollup', true),
  ('post_variants', 'update', 'post_autosave', true),
  ('post_variants', 'update', 'post_create', true),
  ('post_variants', 'update', 'post_delete', true),
  ('post_variants', 'update', 'post_edit', true),
  ('post_variants', 'update', 'post_reschedule', true),
  ('post_variants', 'update', 'post_restore', true),
  ('post_variants', 'update', 'post_save', true),
  ('post_variants', 'update', 'post_schedule', true),
  ('post_variants', 'update', 'post_unschedule', true),
  ('post_variants', 'update', 'purge_rows', true),
  ('post_variants', 'update', 'record_feed_items', true),
  ('post_variants', 'update', 'recurrence_delete', true),
  ('post_variants', 'update', 'recurrence_expand_apply', true),
  ('post_variants', 'update', 'recurrence_pause', true),
  ('post_variants', 'update', 'recurrence_save', true),
  ('post_variants', 'update', 'resolve_operation', true),
  ('post_variants', 'update', 'sweep_blocked_moves', true),
  ('post_variants', 'update', 'zone_recompute_apply', true),
  ('post_variants', 'delete', 'commit_import', false),
  ('post_variants', 'delete', 'post_autosave', false),
  ('post_variants', 'delete', 'post_create', false),
  ('post_variants', 'delete', 'post_restore', false),
  ('post_variants', 'delete', 'post_save', false),
  ('post_variants', 'delete', 'purge_rows', false),
  ('post_variants', 'delete', 'record_feed_items', false),
  ('post_variants', 'delete', 'recurrence_delete', false),
  ('post_variants', 'delete', 'recurrence_expand_apply', false),
  ('post_variants', 'delete', 'recurrence_pause', false),
  ('post_variants', 'delete', 'recurrence_save', false),
  ('post_versions', 'select', 'admit_due_targets', false),
  ('post_versions', 'select', 'approval_core', false),
  ('post_versions', 'select', 'comment_create', false),
  ('post_versions', 'select', 'commit_import', false),
  ('post_versions', 'select', 'evergreen_fill_apply', false),
  ('post_versions', 'select', 'evergreen_item_add', false),
  ('post_versions', 'select', 'evergreen_pool_preview', false),
  ('post_versions', 'select', 'evergreen_pools_page', false),
  ('post_versions', 'select', 'export_run', false),
  ('post_versions', 'select', 'notice_candidates', false),
  ('post_versions', 'select', 'notice_recipients', false),
  ('post_versions', 'select', 'notification_fan_out', false),
  ('post_versions', 'select', 'operation_media_lock', false),
  ('post_versions', 'select', 'operation_media_pin', false),
  ('post_versions', 'select', 'operation_rollup', false),
  ('post_versions', 'select', 'portal_grant_admin', false),
  ('post_versions', 'select', 'portal_session', false),
  ('post_versions', 'select', 'post_autosave', false),
  ('post_versions', 'select', 'post_delete', false),
  ('post_versions', 'select', 'post_edit', false),
  ('post_versions', 'select', 'post_restore', false),
  ('post_versions', 'select', 'post_save', false),
  ('post_versions', 'select', 'post_schedule', false),
  ('post_versions', 'select', 'post_unschedule', false),
  ('post_versions', 'select', 'purge_expired', false),
  ('post_versions', 'select', 'purge_rows', false),
  ('post_versions', 'select', 'record_feed_items', false),
  ('post_versions', 'select', 'recurrence_delete', false),
  ('post_versions', 'select', 'recurrence_expand_apply', false),
  ('post_versions', 'select', 'recurrence_pause', false),
  ('post_versions', 'select', 'recurrence_save', false),
  ('post_versions', 'select', 'share_admin', false),
  ('post_versions', 'select', 'share_session', false),
  ('post_versions', 'insert', 'commit_import', false),
  ('post_versions', 'insert', 'evergreen_fill_apply', false),
  ('post_versions', 'insert', 'post_autosave', false),
  ('post_versions', 'insert', 'post_create', false),
  ('post_versions', 'insert', 'post_edit', false),
  ('post_versions', 'insert', 'post_restore', false),
  ('post_versions', 'insert', 'post_save', false),
  ('post_versions', 'insert', 'record_feed_items', false),
  ('post_versions', 'insert', 'recurrence_expand_apply', false),
  ('post_versions', 'update', 'comment_create', true),
  ('post_versions', 'update', 'portal_session', true),
  ('post_versions', 'update', 'post_schedule', true),
  ('post_versions', 'update', 'post_unschedule', true),
  ('post_versions', 'delete', 'post_autosave', false),
  ('post_versions', 'delete', 'purge_expired', false),
  ('post_versions', 'delete', 'purge_rows', false),
  ('post_versions', 'delete', 'recurrence_delete', false),
  ('post_versions', 'delete', 'recurrence_pause', false),
  ('post_versions', 'delete', 'recurrence_save', false),
  ('posts', 'select', 'admit_due_targets', false),
  ('posts', 'select', 'allocate_queue_slot', false),
  ('posts', 'select', 'approval_core', false),
  ('posts', 'select', 'approval_policy_deactivate', false),
  ('posts', 'select', 'calendar_events_after', false),
  ('posts', 'select', 'calendar_events_since', false),
  ('posts', 'select', 'channel_disconnect', false),
  ('posts', 'select', 'comment_create', false),
  ('posts', 'select', 'commit_import', false),
  ('posts', 'select', 'evergreen_fill_apply', false),
  ('posts', 'select', 'evergreen_item_add', false),
  ('posts', 'select', 'evergreen_pool_preview', false),
  ('posts', 'select', 'evergreen_pools_page', false),
  ('posts', 'select', 'export_run', false),
  ('posts', 'select', 'idea_link', false),
  ('posts', 'select', 'instance_admin', false),
  ('posts', 'select', 'ledger_prelock', false),
  ('posts', 'select', 'notice_candidates', false),
  ('posts', 'select', 'notice_recipients', false),
  ('posts', 'select', 'notification_fan_out', false),
  ('posts', 'select', 'operation_cancel', false),
  ('posts', 'select', 'operation_rollup', false),
  ('posts', 'select', 'portal_grant_admin', false),
  ('posts', 'select', 'portal_session', false),
  ('posts', 'select', 'post_autosave', false),
  ('posts', 'select', 'post_campaign_set', false),
  ('posts', 'select', 'post_create', false),
  ('posts', 'select', 'post_delete', false),
  ('posts', 'select', 'post_edit', false),
  ('posts', 'select', 'post_labels_set', false),
  ('posts', 'select', 'post_reschedule', false),
  ('posts', 'select', 'post_restore', false),
  ('posts', 'select', 'post_save', false),
  ('posts', 'select', 'post_schedule', false),
  ('posts', 'select', 'post_unschedule', false),
  ('posts', 'select', 'purge_expired', false),
  ('posts', 'select', 'purge_rows', false),
  ('posts', 'select', 'queue_delete', false),
  ('posts', 'select', 'record_feed_items', false),
  ('posts', 'select', 'recurrence_delete', false),
  ('posts', 'select', 'recurrence_expand_apply', false),
  ('posts', 'select', 'recurrence_pause', false),
  ('posts', 'select', 'recurrence_save', false),
  ('posts', 'select', 'resolve_operation', false),
  ('posts', 'select', 'share_admin', false),
  ('posts', 'select', 'share_session', false),
  ('posts', 'select', 'sweep_blocked_moves', false),
  ('posts', 'select', 'zone_recompute_apply', false),
  ('posts', 'select', 'zone_recompute_candidates', false),
  ('posts', 'insert', 'commit_import', false),
  ('posts', 'insert', 'evergreen_fill_apply', false),
  ('posts', 'insert', 'post_autosave', false),
  ('posts', 'insert', 'post_create', false),
  ('posts', 'insert', 'post_restore', false),
  ('posts', 'insert', 'post_save', false),
  ('posts', 'insert', 'record_feed_items', false),
  ('posts', 'insert', 'recurrence_expand_apply', false),
  ('posts', 'update', 'admit_due_targets', true),
  ('posts', 'update', 'allocate_queue_slot', true),
  ('posts', 'update', 'approval_core', true),
  ('posts', 'update', 'channel_disconnect', true),
  ('posts', 'update', 'commit_import', true),
  ('posts', 'update', 'evergreen_fill_apply', true),
  ('posts', 'update', 'ledger_prelock', true),
  ('posts', 'update', 'operation_rollup', true),
  ('posts', 'update', 'post_autosave', true),
  ('posts', 'update', 'post_campaign_set', true),
  ('posts', 'update', 'post_create', true),
  ('posts', 'update', 'post_delete', true),
  ('posts', 'update', 'post_edit', true),
  ('posts', 'update', 'post_labels_set', true),
  ('posts', 'update', 'post_reschedule', true),
  ('posts', 'update', 'post_restore', true),
  ('posts', 'update', 'post_save', true),
  ('posts', 'update', 'post_schedule', true),
  ('posts', 'update', 'post_unschedule', true),
  ('posts', 'update', 'purge_rows', true),
  ('posts', 'update', 'queue_delete', true),
  ('posts', 'update', 'record_feed_items', true),
  ('posts', 'update', 'recurrence_delete', true),
  ('posts', 'update', 'recurrence_expand_apply', true),
  ('posts', 'update', 'recurrence_pause', true),
  ('posts', 'update', 'recurrence_save', true),
  ('posts', 'update', 'resolve_operation', true),
  ('posts', 'update', 'sweep_blocked_moves', true),
  ('posts', 'update', 'zone_recompute_apply', true),
  ('posts', 'delete', 'purge_expired', false),
  ('posts', 'delete', 'purge_rows', false),
  ('posts', 'delete', 'recurrence_delete', false),
  ('posts', 'delete', 'recurrence_pause', false),
  ('posts', 'delete', 'recurrence_save', false),
  ('provider_apps', 'select', 'provider_app_ensure', false),
  ('provider_apps', 'select', 'provider_apps_reseal_batch', false),
  ('provider_apps', 'select', 'provider_apps_reseal_write', false),
  ('provider_apps', 'select', 'sealed_key_ids', false),
  ('provider_apps', 'insert', 'provider_app_ensure', false),
  ('provider_apps', 'update', 'provider_apps_reseal_write', true),
  ('provider_instance_apps', 'select', 'instance_app_get', false),
  ('provider_instance_apps', 'select', 'instance_app_put', false),
  ('provider_instance_apps', 'select', 'instance_apps_reseal_batch', false),
  ('provider_instance_apps', 'select', 'instance_apps_reseal_write', false),
  ('provider_instance_apps', 'select', 'purge_expired', false),
  ('provider_instance_apps', 'select', 'sealed_key_ids', false),
  ('provider_instance_apps', 'insert', 'instance_app_put', false),
  ('provider_instance_apps', 'update', 'instance_apps_reseal_write', true),
  ('provider_instance_apps', 'delete', 'instance_app_put', false),
  ('provider_instance_apps', 'delete', 'purge_expired', false),
  ('provider_quota_ledger', 'select', 'channel_quota_used', false),
  ('provider_quota_ledger', 'select', 'operation_attempt_start', false),
  ('provider_quota_ledger', 'select', 'operation_usage', false),
  ('provider_quota_ledger', 'select', 'purge_expired', false),
  ('provider_quota_ledger', 'select', 'purge_rows', false),
  ('provider_quota_ledger', 'insert', 'operation_attempt_start', false),
  ('provider_quota_ledger', 'update', 'operation_usage', true),
  ('provider_quota_ledger', 'delete', 'purge_expired', false),
  ('provider_quota_ledger', 'delete', 'purge_rows', false),
  ('queue_channels', 'select', 'allocate_queue_slot', false),
  ('queue_channels', 'select', 'commit_import', false),
  ('queue_channels', 'select', 'evergreen_fill_apply', false),
  ('queue_channels', 'select', 'evergreen_item_add', false),
  ('queue_channels', 'select', 'evergreen_pool_preview', false),
  ('queue_channels', 'select', 'evergreen_pools_page', false),
  ('queue_channels', 'select', 'export_run', false),
  ('queue_channels', 'select', 'purge_rows', false),
  ('queue_channels', 'select', 'queue_save', false),
  ('queue_channels', 'insert', 'queue_save', false),
  ('queue_channels', 'delete', 'purge_rows', false),
  ('queue_channels', 'delete', 'queue_save', false),
  ('queue_slot_claims', 'select', 'allocate_queue_slot', false),
  ('queue_slot_claims', 'select', 'approval_core', false),
  ('queue_slot_claims', 'select', 'commit_import', false),
  ('queue_slot_claims', 'select', 'evergreen_fill_apply', false),
  ('queue_slot_claims', 'select', 'evergreen_pool_preview', false),
  ('queue_slot_claims', 'select', 'evergreen_pools_page', false),
  ('queue_slot_claims', 'select', 'post_reschedule', false),
  ('queue_slot_claims', 'select', 'post_schedule', false),
  ('queue_slot_claims', 'select', 'post_unschedule', false),
  ('queue_slot_claims', 'select', 'purge_rows', false),
  ('queue_slot_claims', 'select', 'resolve_operation', false),
  ('queue_slot_claims', 'select', 'zone_recompute_apply', false),
  ('queue_slot_claims', 'insert', 'allocate_queue_slot', false),
  ('queue_slot_claims', 'insert', 'commit_import', false),
  ('queue_slot_claims', 'insert', 'evergreen_fill_apply', false),
  ('queue_slot_claims', 'insert', 'zone_recompute_apply', false),
  ('queue_slot_claims', 'delete', 'allocate_queue_slot', false),
  ('queue_slot_claims', 'delete', 'approval_core', false),
  ('queue_slot_claims', 'delete', 'post_reschedule', false),
  ('queue_slot_claims', 'delete', 'post_schedule', false),
  ('queue_slot_claims', 'delete', 'post_unschedule', false),
  ('queue_slot_claims', 'delete', 'purge_rows', false),
  ('queue_slot_claims', 'delete', 'resolve_operation', false),
  ('queue_slot_claims', 'delete', 'zone_recompute_apply', false),
  ('queue_slots', 'select', 'evergreen_pool_preview', false),
  ('queue_slots', 'select', 'evergreen_pools_page', false),
  ('queue_slots', 'select', 'export_run', false),
  ('queue_slots', 'select', 'purge_rows', false),
  ('queue_slots', 'select', 'queue_save', false),
  ('queue_slots', 'insert', 'queue_save', false),
  ('queue_slots', 'delete', 'purge_rows', false),
  ('queue_slots', 'delete', 'queue_save', false),
  ('queues', 'select', 'admit_due_targets', false),
  ('queues', 'select', 'allocate_queue_slot', false),
  ('queues', 'select', 'commit_import', false),
  ('queues', 'select', 'evergreen_fill_apply', false),
  ('queues', 'select', 'evergreen_pool_preview', false),
  ('queues', 'select', 'evergreen_pool_save', false),
  ('queues', 'select', 'evergreen_pools_page', false),
  ('queues', 'select', 'export_run', false),
  ('queues', 'select', 'pause_queue', false),
  ('queues', 'select', 'purge_rows', false),
  ('queues', 'select', 'queue_delete', false),
  ('queues', 'select', 'queue_save', false),
  ('queues', 'select', 'resume_queue', false),
  ('queues', 'insert', 'queue_save', false),
  ('queues', 'update', 'allocate_queue_slot', true),
  ('queues', 'update', 'commit_import', true),
  ('queues', 'update', 'evergreen_fill_apply', true),
  ('queues', 'update', 'evergreen_pool_save', true),
  ('queues', 'update', 'pause_queue', true),
  ('queues', 'update', 'queue_delete', true),
  ('queues', 'update', 'queue_save', true),
  ('queues', 'update', 'resume_queue', true),
  ('queues', 'delete', 'purge_rows', false),
  ('queues', 'delete', 'queue_delete', false),
  ('rate_buckets', 'select', 'bucket_pause', false),
  ('rate_buckets', 'select', 'bucket_take', false),
  ('rate_buckets', 'select', 'bucket_take_scoped', false),
  ('rate_buckets', 'select', 'operation_attempt_start', false),
  ('rate_buckets', 'select', 'purge_expired', false),
  ('rate_buckets', 'insert', 'bucket_pause', false),
  ('rate_buckets', 'insert', 'bucket_take', false),
  ('rate_buckets', 'insert', 'bucket_take_scoped', false),
  ('rate_buckets', 'insert', 'operation_attempt_start', false),
  ('rate_buckets', 'update', 'bucket_pause', true),
  ('rate_buckets', 'update', 'bucket_take', true),
  ('rate_buckets', 'update', 'bucket_take_scoped', true),
  ('rate_buckets', 'update', 'operation_attempt_start', true),
  ('rate_buckets', 'delete', 'bucket_take', false),
  ('rate_buckets', 'delete', 'purge_expired', false),
  ('recurrence_rules', 'select', 'approval_core', false),
  ('recurrence_rules', 'select', 'export_run', false),
  ('recurrence_rules', 'select', 'purge_rows', false),
  ('recurrence_rules', 'select', 'recurrence_delete', false),
  ('recurrence_rules', 'select', 'recurrence_expand_apply', false),
  ('recurrence_rules', 'select', 'recurrence_pause', false),
  ('recurrence_rules', 'select', 'recurrence_resume', false),
  ('recurrence_rules', 'select', 'recurrence_rules_page', false),
  ('recurrence_rules', 'select', 'recurrence_save', false),
  ('recurrence_rules', 'insert', 'recurrence_save', false),
  ('recurrence_rules', 'update', 'approval_core', true),
  ('recurrence_rules', 'update', 'recurrence_delete', true),
  ('recurrence_rules', 'update', 'recurrence_expand_apply', true),
  ('recurrence_rules', 'update', 'recurrence_pause', true),
  ('recurrence_rules', 'update', 'recurrence_resume', true),
  ('recurrence_rules', 'update', 'recurrence_save', true),
  ('recurrence_rules', 'delete', 'purge_rows', false),
  ('recurrence_rules', 'delete', 'recurrence_delete', false),
  ('restore_state', 'select', 'restore_begin', false),
  ('restore_state', 'select', 'restore_finish', false),
  ('restore_state', 'select', 'restore_mark_raise', false),
  ('restore_state', 'select', 'restore_mark_stored', false),
  ('restore_state', 'select', 'restore_state_read', false),
  ('restore_state', 'update', 'restore_begin', true),
  ('restore_state', 'update', 'restore_finish', true),
  ('restore_state', 'update', 'restore_mark_raise', true),
  ('restore_state', 'update', 'restore_mark_stored', true),
  ('channels', 'select', 'restore_hold', false),
  ('channels', 'update', 'restore_hold', false),
  ('operations', 'select', 'restore_hold', false),
  ('operations', 'update', 'restore_hold', true),
  ('outbox', 'insert', 'restore_hold', false),
  ('post_variants', 'select', 'restore_hold', false),
  ('post_variants', 'update', 'restore_hold', true),
  ('posts', 'select', 'restore_hold', false),
  ('posts', 'update', 'restore_hold', false),
  ('rss_feeds', 'select', 'restore_feeds', false),
  ('rss_feeds', 'update', 'restore_feeds', true),
  ('workspaces', 'select', 'restore_hold', false),
  ('workspaces', 'select', 'restore_workspaces', false),
  ('workspaces', 'update', 'restore_hold', true),
  ('channels', 'select', 'restore_went_out', false),
  ('operation_evidence', 'insert', 'restore_went_out', false),
  ('operation_resolutions', 'insert', 'restore_went_out', false),
  ('operations', 'insert', 'restore_went_out', false),
  ('operations', 'select', 'restore_went_out', false),
  ('operations', 'update', 'restore_went_out', false),
  ('outbox', 'insert', 'restore_went_out', false),
  ('post_variants', 'select', 'restore_went_out', false),
  ('post_variants', 'update', 'restore_went_out', true),
  ('post_versions', 'select', 'restore_went_out', false),
  ('posts', 'select', 'restore_went_out', false),
  ('posts', 'update', 'restore_went_out', false),
  ('workspaces', 'select', 'restore_confirm', false),
  ('workspaces', 'update', 'restore_confirm', true),
  ('organization_members', 'select', 'restore_confirm', false),
  ('roles', 'select', 'restore_confirm', false),
  ('workspace_members', 'select', 'restore_confirm', false),
  ('organization_members', 'select', 'restore_went_out', false),
  ('roles', 'select', 'restore_went_out', false),
  ('workspace_members', 'select', 'restore_went_out', false),
  ('workspaces', 'select', 'restore_went_out', false),
  ('digest_runs', 'select', 'restore_digest', false),
  ('digest_runs', 'insert', 'restore_digest', false),
  ('audit_access_actions', 'select', 'audit_append', false),
  ('outbox', 'insert', 'audit_append', false),
  ('audit_logs', 'select', 'access_ledger_read', false),
  ('agent_policies', 'select', 'restore_access', false),
  ('agent_policies', 'update', 'restore_access', true),
  ('api_key_workspaces', 'select', 'restore_access', false),
  ('api_keys', 'select', 'restore_access', false),
  ('api_keys', 'update', 'restore_access', true),
  ('audit_logs', 'select', 'restore_access', false),
  ('channel_credentials', 'select', 'restore_access', false),
  ('channel_credentials', 'update', 'restore_access', true),
  ('channels', 'select', 'restore_access', false),
  ('channels', 'update', 'restore_access', true),
  ('erasure_requests', 'select', 'restore_access', false),
  ('erasure_requests', 'insert', 'restore_access', false),
  ('erasure_requests', 'update', 'restore_access', true),
  ('instance_admins', 'select', 'restore_access', false),
  ('notification_targets', 'select', 'restore_access', false),
  ('notification_targets', 'update', 'restore_access', true),
  ('notification_targets', 'delete', 'restore_access', false),
  ('oauth_workspace_grants', 'select', 'restore_access', false),
  ('oauth_workspace_grants', 'update', 'restore_access', true),
  ('operations', 'select', 'restore_access', false),
  ('operations', 'update', 'restore_access', true),
  ('organization_members', 'select', 'restore_access', false),
  ('organization_members', 'update', 'restore_access', true),
  ('organization_members', 'delete', 'restore_access', false),
  ('organization_sso_domains', 'select', 'restore_access', false),
  ('organization_sso_domains', 'update', 'restore_access', true),
  ('organizations', 'select', 'restore_access', false),
  ('organizations', 'update', 'restore_access', true),
  ('post_variants', 'select', 'restore_access', false),
  ('post_variants', 'update', 'restore_access', true),
  ('posts', 'select', 'restore_access', false),
  ('posts', 'update', 'restore_access', true),
  ('roles', 'select', 'restore_access', false),
  ('roles', 'update', 'restore_access', true),
  ('sso_providers', 'select', 'restore_access', false),
  ('workspace_members', 'select', 'restore_access', false),
  ('workspace_members', 'update', 'restore_access', true),
  ('workspace_members', 'delete', 'restore_access', false),
  ('workspaces', 'select', 'restore_access', false),
  ('workspaces', 'update', 'restore_access', true),
  ('api_keys', 'select', 'api_key_rehash', false),
  ('api_keys', 'update', 'api_key_rehash', true),
  ('bot_claims', 'select', 'bot_claim_older', false),
  ('channel_credentials', 'select', 'bot_claim_older', false),
  ('connect_challenges', 'select', 'bot_claim_older', false),
  ('organization_members', 'select', 'bot_claim_older', false),
  ('roles', 'select', 'bot_claim_older', false),
  ('workspace_members', 'select', 'bot_claim_older', false),
  ('workspaces', 'select', 'bot_claim_older', false),
  ('api_keys', 'select', 'pepper_versions', false),
  ('bot_claims', 'select', 'pepper_versions', false),
  ('channel_credentials', 'select', 'pepper_versions', false),
  ('connect_challenges', 'select', 'pepper_versions', false),
  ('email_suppressions', 'select', 'pepper_versions', false),
  ('erasure_ledger', 'select', 'pepper_versions', false),
  ('erasure_requests', 'select', 'pepper_versions', false),
  ('organization_sso_domains', 'select', 'pepper_versions', false),
  ('outbox', 'select', 'restore_drop_unsent', false),
  ('outbox', 'delete', 'restore_drop_unsent', false),
  ('email_outbox', 'select', 'restore_drop_unsent', false),
  ('email_outbox', 'update', 'restore_drop_unsent', true),
  ('notification_deliveries', 'select', 'restore_drop_unsent', false),
  ('notification_deliveries', 'update', 'restore_drop_unsent', true),
  ('admin_links', 'select', 'restore_revoke', false),
  ('admin_links', 'delete', 'restore_revoke', false),
  ('invitations', 'select', 'restore_revoke', false),
  ('invitations', 'update', 'restore_revoke', true),
  ('media_upload_links', 'select', 'restore_revoke', false),
  ('media_upload_links', 'delete', 'restore_revoke', false),
  ('organization_invitations', 'select', 'restore_revoke', false),
  ('organization_invitations', 'update', 'restore_revoke', true),
  ('portal_grants', 'select', 'restore_revoke', false),
  ('portal_grants', 'update', 'restore_revoke', true),
  ('share_links', 'select', 'restore_revoke', false),
  ('share_links', 'update', 'restore_revoke', true),
  ('retention_classes', 'select', 'ensure_partitions', false),
  ('retention_classes', 'select', 'purge_expired', false),
  ('roles', 'select', 'allocate_queue_slot', false),
  ('roles', 'select', 'api_rank', false),
  ('roles', 'select', 'approval_core', false),
  ('roles', 'select', 'approval_policy_deactivate', false),
  ('roles', 'select', 'approval_policy_save', false),
  ('roles', 'select', 'audit_export_claim', false),
  ('roles', 'select', 'audit_export_request', false),
  ('roles', 'select', 'audit_retention_set', false),
  ('roles', 'select', 'campaign_archive', false),
  ('roles', 'select', 'campaign_save', false),
  ('roles', 'select', 'channel_check_begin', false),
  ('roles', 'select', 'channel_connect', false),
  ('roles', 'select', 'channel_disable', false),
  ('roles', 'select', 'channel_disconnect', false),
  ('roles', 'select', 'channel_enable', false),
  ('roles', 'select', 'channel_defaults_set', false),
  ('roles', 'select', 'channel_rename', false),
  ('roles', 'select', 'channel_health_record', false),
  ('roles', 'select', 'channels_expiring_unrefreshable', false),
  ('roles', 'select', 'comment_create', false),
  ('roles', 'select', 'comment_resolve', false),
  ('roles', 'select', 'comment_visibility', false),
  ('roles', 'select', 'commit_import', false),
  ('roles', 'select', 'confirm_linked_channel', false),
  ('roles', 'select', 'confirming_operations', false),
  ('roles', 'select', 'connect_challenge_put', false),
  ('roles', 'select', 'connect_challenge_renew', false),
  ('roles', 'select', 'connect_challenge_status', false),
  ('roles', 'select', 'connect_challenge_take', false),
  ('roles', 'select', 'connect_link', false),
  ('roles', 'select', 'credential_destroy', false),
  ('roles', 'select', 'credential_open', false),
  ('roles', 'select', 'credential_open_revoking', false),
  ('roles', 'select', 'credential_put', false),
  ('roles', 'select', 'credential_refresh_begin', false),
  ('roles', 'select', 'credential_refresh_commit', false),
  ('roles', 'select', 'credential_refresh_fail', false),
  ('roles', 'select', 'deletion_request', false),
  ('roles', 'select', 'erasure_request', false),
  ('roles', 'select', 'evergreen_fill_apply', false),
  ('roles', 'select', 'evergreen_item_add', false),
  ('roles', 'select', 'evergreen_item_remove', false),
  ('roles', 'select', 'evergreen_pool_delete', false),
  ('roles', 'select', 'evergreen_pool_preview', false),
  ('roles', 'select', 'evergreen_pool_save', false),
  ('roles', 'select', 'evergreen_pools_page', false),
  ('roles', 'select', 'export_request', false),
  ('roles', 'select', 'export_run', false),
  ('roles', 'select', 'first_post_confirmed', false),
  ('roles', 'select', 'hashtag_group_delete', false),
  ('roles', 'select', 'hashtag_group_save', false),
  ('roles', 'select', 'idea_delete', false),
  ('roles', 'select', 'idea_link', false),
  ('roles', 'select', 'idea_save', false),
  ('roles', 'select', 'import_cancel', false),
  ('roles', 'select', 'import_commit_request', false),
  ('roles', 'select', 'import_fetch_begin', false),
  ('roles', 'select', 'import_media_register', false),
  ('roles', 'select', 'import_row_edit', false),
  ('roles', 'select', 'import_rows_set', false),
  ('roles', 'select', 'import_stage', false),
  ('roles', 'select', 'import_validate_request', false),
  ('roles', 'select', 'instance_app_get', false),
  ('roles', 'select', 'instance_app_put', false),
  ('roles', 'select', 'invitation_accept', false),
  ('roles', 'select', 'invitation_peek', false),
  ('roles', 'select', 'invitation_create', false),
  ('roles', 'select', 'invitation_revoke', false),
  ('roles', 'select', 'label_delete', false),
  ('roles', 'select', 'label_save', false),
  ('roles', 'select', 'link_shortener_config_delete', false),
  ('roles', 'select', 'link_shortener_config_put', false),
  ('roles', 'select', 'link_shortener_key_open', false),
  ('roles', 'select', 'media_advance', false),
  ('roles', 'select', 'media_delete', false),
  ('roles', 'select', 'media_derivative_put', false),
  ('roles', 'select', 'media_mark_uploaded', false),
  ('roles', 'select', 'media_object_removed', false),
  ('roles', 'select', 'media_register', false),
  ('roles', 'select', 'media_set_metadata', false),
  ('roles', 'select', 'media_set_multipart', false),
  ('roles', 'select', 'member_remove', false),
  ('roles', 'select', 'member_needs_approval_set', false),
  ('roles', 'select', 'member_role_set', false),
  ('roles', 'select', 'mention_cache_put', false),
  ('roles', 'select', 'notice_create', false),
  ('roles', 'select', 'notice_recipients', false),
  ('roles', 'select', 'notification_delivery_claim', false),
  ('roles', 'select', 'notification_delivery_mark', false),
  ('roles', 'select', 'notification_fan_out', false),
  ('roles', 'select', 'notification_target_delete', false),
  ('roles', 'select', 'notification_target_open', false),
  ('roles', 'select', 'notification_target_save', false),
  ('roles', 'select', 'oauth_flow_put', false),
  ('roles', 'select', 'oauth_flow_take', false),
  ('roles', 'select', 'operation_cancel', false),
  ('roles', 'select', 'operation_transition', false),
  ('roles', 'select', 'organization_member_remove', false),
  ('roles', 'select', 'pause_queue', false),
  ('roles', 'select', 'portal_contact_add', false),
  ('roles', 'select', 'portal_grant_admin', false),
  ('roles', 'select', 'post_autosave', false),
  ('roles', 'select', 'post_campaign_set', false),
  ('roles', 'select', 'post_create', false),
  ('roles', 'select', 'post_delete', false),
  ('roles', 'select', 'post_edit', false),
  ('roles', 'select', 'post_labels_set', false),
  ('roles', 'select', 'post_reschedule', false),
  ('roles', 'select', 'post_restore', false),
  ('roles', 'select', 'post_save', false),
  ('roles', 'select', 'post_schedule', false),
  ('roles', 'select', 'post_unschedule', false),
  ('roles', 'select', 'provider_app_ensure', false),
  ('roles', 'select', 'purge_rows', false),
  ('roles', 'select', 'queue_delete', false),
  ('roles', 'select', 'queue_save', false),
  ('roles', 'select', 'record_evidence', false),
  ('roles', 'select', 'record_feed_items', false),
  ('roles', 'select', 'recurrence_delete', false),
  ('roles', 'select', 'recurrence_expand_apply', false),
  ('roles', 'select', 'recurrence_pause', false),
  ('roles', 'select', 'recurrence_resume', false),
  ('roles', 'select', 'recurrence_save', false),
  ('roles', 'select', 'replay_ownerless', false),
  ('roles', 'select', 'resolve_operation', false),
  ('roles', 'select', 'resolve_workspace_access', false),
  ('roles', 'select', 'resume_queue', false),
  ('roles', 'select', 'role_archive', false),
  ('roles', 'select', 'role_create', false),
  ('roles', 'select', 'role_update', false),
  ('roles', 'select', 'role_workspace_guard', false),
  ('roles', 'select', 'rss_feed_delete', false),
  ('roles', 'select', 'rss_feed_pause', false),
  ('roles', 'select', 'rss_feed_resume', false),
  ('roles', 'select', 'rss_feed_save', false),
  ('roles', 'select', 'share_admin', false),
  ('roles', 'select', 'short_link_record', false),
  ('roles', 'select', 'snippet_delete', false),
  ('roles', 'select', 'snippet_save', false),
  ('roles', 'select', 'template_delete', false),
  ('roles', 'select', 'template_save', false),
  ('roles', 'select', 'user_export_read', false),
  ('roles', 'select', 'utm_preset_delete', false),
  ('roles', 'select', 'utm_preset_save', false),
  ('roles', 'select', 'workspace_archive', false),
  ('roles', 'select', 'workspace_avatar_set', false),
  ('roles', 'select', 'workspace_branding_save', false),
  ('roles', 'select', 'workspace_create', false),
  ('roles', 'select', 'workspace_owner_guard', false),
  ('roles', 'select', 'workspace_salt_ensure', false),
  ('roles', 'select', 'workspace_unarchive', false),
  ('roles', 'insert', 'role_create', false),
  ('roles', 'update', 'role_archive', true),
  ('roles', 'update', 'role_update', true),
  ('roles', 'delete', 'purge_rows', false),
  ('rss_feed_channels', 'select', 'export_run', false),
  ('rss_feed_channels', 'select', 'purge_rows', false),
  ('rss_feed_channels', 'select', 'record_feed_items', false),
  ('rss_feed_channels', 'select', 'rss_feeds_claim', false),
  ('rss_feed_channels', 'insert', 'rss_feed_save', false),
  ('rss_feed_channels', 'delete', 'purge_rows', false),
  ('rss_feeds', 'select', 'export_run', false),
  ('rss_feeds', 'select', 'notice_candidates', false),
  ('rss_feeds', 'select', 'notice_recipients', false),
  ('rss_feeds', 'select', 'purge_rows', false),
  ('rss_feeds', 'select', 'record_feed_items', false),
  ('rss_feeds', 'select', 'rss_feed_delete', false),
  ('rss_feeds', 'select', 'rss_feed_failed', false),
  ('rss_feeds', 'select', 'rss_feed_pause', false),
  ('rss_feeds', 'select', 'rss_feed_resume', false),
  ('rss_feeds', 'select', 'rss_feed_save', false),
  ('rss_feeds', 'select', 'rss_feeds_claim', false),
  ('rss_feeds', 'insert', 'rss_feed_save', false),
  ('rss_feeds', 'update', 'record_feed_items', true),
  ('rss_feeds', 'update', 'rss_feed_delete', true),
  ('rss_feeds', 'update', 'rss_feed_failed', true),
  ('rss_feeds', 'update', 'rss_feed_pause', true),
  ('rss_feeds', 'update', 'rss_feed_resume', true),
  ('rss_feeds', 'update', 'rss_feeds_claim', true),
  ('rss_feeds', 'delete', 'purge_rows', false),
  ('rss_feeds', 'delete', 'rss_feed_delete', false),
  ('rss_items', 'select', 'purge_expired', false),
  ('rss_items', 'select', 'purge_rows', false),
  ('rss_items', 'select', 'record_feed_items', false),
  ('rss_items', 'insert', 'record_feed_items', false),
  ('rss_items', 'update', 'record_feed_items', true),
  ('rss_items', 'delete', 'purge_expired', false),
  ('rss_items', 'delete', 'purge_rows', false),
  ('approval_policies', 'select', 'record_feed_items', false),
  ('channel_capability_snapshots', 'select', 'rss_feeds_claim', false),
  ('organization_members', 'select', 'rss_feed_queue_set', false),
  ('queue_channels', 'select', 'record_feed_items', false),
  ('queue_channels', 'select', 'rss_feed_queue_set', false),
  ('queue_slot_claims', 'select', 'record_feed_items', false),
  ('queue_slot_claims', 'select', 'rss_feeds_claim', false),
  ('queue_slot_claims', 'insert', 'record_feed_items', false),
  ('queue_slot_claims', 'delete', 'record_feed_items', false),
  ('queue_slots', 'select', 'rss_feeds_claim', false),
  ('queues', 'select', 'record_feed_items', false),
  ('queues', 'select', 'rss_feed_queue_set', false),
  ('queues', 'select', 'rss_feeds_claim', false),
  -- A row lock is judged by the update policy, which lets nothing be written.
  ('queues', 'update', 'record_feed_items', false),
  ('queues', 'update', 'rss_feed_queue_set', false),
  ('roles', 'select', 'rss_feed_queue_set', false),
  ('rss_feed_channels', 'select', 'rss_feed_queue_set', false),
  ('rss_feeds', 'select', 'queue_delete', false),
  ('rss_feeds', 'select', 'rss_feed_queue_set', false),
  ('rss_feeds', 'update', 'queue_delete', false),
  ('rss_feeds', 'update', 'rss_feed_queue_set', true),
  ('workspace_members', 'select', 'rss_feed_queue_set', false),
  ('workspaces', 'select', 'rss_feed_queue_set', false),
  ('session_step_ups', 'select', 'purge_expired', false),
  ('session_step_ups', 'select', 'step_up_read', false),
  ('session_step_ups', 'insert', 'step_up_record', false),
  ('session_step_ups', 'delete', 'purge_expired', false),
  ('share_link_connect', 'select', 'connect_link', false),
  ('share_link_connect', 'select', 'purge_rows', false),
  ('share_link_connect', 'insert', 'share_admin', false),
  ('share_link_connect', 'delete', 'purge_rows', false),
  ('share_link_devices', 'select', 'purge_rows', false),
  ('share_link_devices', 'select', 'share_context', false),
  ('share_link_devices', 'select', 'share_open', false),
  ('share_link_devices', 'insert', 'share_open', false),
  ('share_link_devices', 'delete', 'purge_rows', false),
  ('share_link_devices', 'delete', 'share_open', false),
  ('share_link_items', 'select', 'post_autosave', false),
  ('share_link_items', 'select', 'purge_expired', false),
  ('share_link_items', 'select', 'purge_rows', false),
  ('share_link_items', 'select', 'share_admin', false),
  ('share_link_items', 'select', 'share_session', false),
  ('share_link_items', 'insert', 'share_admin', false),
  ('share_link_items', 'delete', 'purge_rows', false),
  ('share_links', 'select', 'connect_link', false),
  ('share_links', 'select', 'purge_expired', false),
  ('share_links', 'select', 'purge_rows', false),
  ('share_links', 'select', 'share_admin', false),
  ('share_links', 'select', 'share_context', false),
  ('share_links', 'select', 'share_open', false),
  ('share_links', 'select', 'share_session', false),
  ('share_links', 'insert', 'share_admin', false),
  ('share_links', 'update', 'connect_link', true),
  ('share_links', 'update', 'share_admin', true),
  ('share_links', 'update', 'share_open', true),
  ('share_links', 'update', 'share_session', true),
  ('share_links', 'delete', 'purge_expired', false),
  ('share_links', 'delete', 'purge_rows', false),
  ('short_links', 'select', 'export_run', false),
  ('short_links', 'select', 'purge_rows', false),
  ('short_links', 'select', 'short_link_record', false),
  ('short_links', 'insert', 'short_link_record', false),
  ('short_links', 'delete', 'purge_rows', false),
  ('snippets', 'select', 'channel_defaults_set', false),
  ('snippets', 'update', 'channel_defaults_set', false),
  ('utm_presets', 'select', 'channel_defaults_set', false),
  ('utm_presets', 'update', 'channel_defaults_set', false),
  ('snippets', 'select', 'export_run', false),
  ('snippets', 'select', 'purge_rows', false),
  ('snippets', 'select', 'rss_feeds_claim', false),
  ('snippets', 'select', 'snippet_delete', false),
  ('snippets', 'select', 'snippet_save', false),
  ('snippets', 'insert', 'snippet_save', false),
  ('snippets', 'update', 'snippet_delete', true),
  ('snippets', 'update', 'snippet_save', true),
  ('snippets', 'delete', 'purge_rows', false),
  ('snippets', 'delete', 'snippet_delete', false),
  ('sso_group_mappings', 'select', 'purge_rows', false),
  ('sso_group_mappings', 'select', 'sso_config', false),
  ('sso_group_mappings', 'select', 'sso_mapping_set', false),
  ('sso_group_mappings', 'select', 'sso_membership_apply', false),
  ('sso_group_mappings', 'insert', 'sso_mapping_set', false),
  ('sso_group_mappings', 'update', 'sso_mapping_set', true),
  ('sso_group_mappings', 'delete', 'purge_rows', false),
  ('sso_group_mappings', 'delete', 'sso_mapping_set', false),
  ('sso_identity', 'select', 'purge_rows', false),
  ('sso_identity', 'select', 'sso_identity_bind', false),
  ('sso_identity', 'select', 'sso_identity_decide', false),
  ('sso_identity', 'select', 'sso_provider_save', false),
  ('sso_identity', 'insert', 'sso_identity_bind', false),
  ('sso_identity', 'delete', 'purge_rows', false),
  ('sso_providers', 'select', 'purge_rows', false),
  ('sso_providers', 'select', 'sealed_key_ids', false),
  ('sso_providers', 'select', 'sso_config', false),
  ('sso_providers', 'select', 'sso_discover', false),
  ('sso_providers', 'select', 'sso_enforcement_set', false),
  ('sso_providers', 'select', 'sso_identity_bind', false),
  ('sso_providers', 'select', 'sso_identity_decide', false),
  ('sso_providers', 'select', 'sso_mapping_set', false),
  ('sso_providers', 'select', 'sso_membership_apply', false),
  ('sso_providers', 'select', 'sso_provider_for_domain', false),
  ('sso_providers', 'select', 'sso_provider_open', false),
  ('sso_providers', 'select', 'sso_provider_save', false),
  ('sso_providers', 'select', 'sso_providers_reseal_batch', false),
  ('sso_providers', 'select', 'sso_providers_reseal_write', false),
  ('sso_providers', 'select', 'sso_session_register', false),
  ('sso_providers', 'select', 'sso_sweep_claim', false),
  ('sso_providers', 'insert', 'sso_provider_save', false),
  ('sso_providers', 'update', 'sso_provider_save', true),
  ('sso_providers', 'update', 'sso_providers_reseal_write', true),
  ('sso_providers', 'delete', 'purge_rows', false),
  ('sso_session_tokens', 'select', 'organization_member_remove', false),
  ('sso_session_tokens', 'select', 'purge_rows', false),
  ('sso_session_tokens', 'select', 'sealed_key_ids', false),
  ('sso_session_tokens', 'select', 'sso_session_cap', false),
  ('sso_session_tokens', 'select', 'sso_session_register', false),
  ('sso_session_tokens', 'select', 'sso_session_tokens_reseal_batch', false),
  ('sso_session_tokens', 'select', 'sso_session_tokens_reseal_write', false),
  ('sso_session_tokens', 'select', 'sso_sweep_claim', false),
  ('sso_session_tokens', 'select', 'sso_sweep_ended', false),
  ('sso_session_tokens', 'select', 'sso_sweep_settle', false),
  ('sso_session_tokens', 'insert', 'sso_session_register', false),
  ('sso_session_tokens', 'update', 'sso_session_tokens_reseal_write', true),
  ('sso_session_tokens', 'update', 'sso_sweep_claim', true),
  ('sso_session_tokens', 'update', 'sso_sweep_settle', true),
  ('sso_session_tokens', 'delete', 'organization_member_remove', false),
  ('sso_session_tokens', 'delete', 'purge_rows', false),
  ('sync_cursors', 'select', 'purge_rows', false),
  ('sync_cursors', 'delete', 'purge_rows', false),
  ('templates', 'select', 'export_run', false),
  ('templates', 'select', 'purge_rows', false),
  ('templates', 'select', 'template_delete', false),
  ('templates', 'select', 'template_save', false),
  ('templates', 'insert', 'template_save', false),
  ('templates', 'update', 'template_delete', true),
  ('templates', 'update', 'template_save', true),
  ('templates', 'delete', 'purge_rows', false),
  ('templates', 'delete', 'template_delete', false),
  ('tenant_data_catalog', 'select', 'export_run', false),
  ('tenant_data_catalog', 'select', 'purge_rows', false),
  ('usage_reservations', 'select', 'operation_usage', false),
  ('usage_reservations', 'select', 'purge_expired', false),
  ('usage_reservations', 'select', 'purge_rows', false),
  ('usage_reservations', 'insert', 'admit_due_targets', false),
  ('usage_reservations', 'insert', 'post_delete', false),
  ('usage_reservations', 'insert', 'post_edit', false),
  ('usage_reservations', 'insert', 'resolve_operation', false),
  ('usage_reservations', 'update', 'operation_usage', true),
  ('usage_reservations', 'delete', 'purge_expired', false),
  ('usage_reservations', 'delete', 'purge_rows', false),
  ('user_profiles', 'select', 'account_joined_by_link', false),
  ('user_profiles', 'select', 'digest_claim', false),
  ('user_profiles', 'select', 'invitation_accept', false),
  ('user_profiles', 'select', 'organization_create', false),
  ('user_profiles', 'select', 'organization_invitation_accept', false),
  ('user_profiles', 'select', 'purge_expired', false),
  ('user_profiles', 'select', 'notice_create', false),
  ('user_profiles', 'select', 'notice_recipients', false),
  ('user_profiles', 'select', 'notification_fan_out', false),
  ('user_profiles', 'select', 'password_recheck_set', false),
  ('user_profiles', 'select', 'sso_break_glass_used', false),
  ('user_profiles', 'select', 'sso_domain_reverify_fail', false),
  ('user_profiles', 'select', 'user_avatar_set', false),
  ('user_profiles', 'select', 'user_locale_of', false),
  ('user_profiles', 'select', 'user_locale_set', false),
  ('user_profiles', 'select', 'user_locale_choose', false),
  ('user_profiles', 'select', 'chosen_locale_of', false),
  ('user_profiles', 'select', 'chosen_locale_by_email', false),
  ('user_profiles', 'insert', 'user_locale_choose', false),
  ('user_profiles', 'insert', 'invitation_accept', false),
  ('user_profiles', 'insert', 'organization_invitation_accept', false),
  ('user_profiles', 'insert', 'password_recheck_set', false),
  ('user_profiles', 'insert', 'user_avatar_set', false),
  ('user_profiles', 'insert', 'user_locale_set', false),
  ('user_profiles', 'update', 'invitation_accept', true),
  ('user_profiles', 'update', 'organization_invitation_accept', true),
  ('user_profiles', 'update', 'password_recheck_set', true),
  ('user_profiles', 'update', 'user_avatar_set', true),
  ('user_profiles', 'update', 'user_locale_set', true),
  ('user_profiles', 'update', 'user_locale_choose', true),
  ('user_profiles', 'delete', 'password_recheck_set', false),
  ('utm_presets', 'select', 'export_run', false),
  ('utm_presets', 'select', 'purge_rows', false),
  ('utm_presets', 'select', 'rss_feeds_claim', false),
  ('utm_presets', 'select', 'utm_preset_delete', false),
  ('utm_presets', 'select', 'utm_preset_save', false),
  ('utm_presets', 'insert', 'utm_preset_save', false),
  ('utm_presets', 'update', 'utm_preset_delete', true),
  ('utm_presets', 'update', 'utm_preset_save', true),
  ('utm_presets', 'delete', 'purge_rows', false),
  ('utm_presets', 'delete', 'utm_preset_delete', false),
  ('worker_heartbeats', 'select', 'purge_expired', false),
  ('worker_heartbeats', 'select', 'copy_report', false),
  ('worker_heartbeats', 'select', 'copy_status', false),
  ('worker_heartbeats', 'select', 'copy_dismiss', false),
  ('worker_heartbeats', 'select', 'worker_status', false),
  ('worker_heartbeats', 'select', 'restore_revoke', false),
  ('worker_heartbeats', 'update', 'restore_revoke', true),
  ('worker_heartbeats', 'insert', 'copy_report', false),
  ('worker_heartbeats', 'update', 'copy_report', true),
  ('worker_heartbeats', 'update', 'copy_dismiss', true),
  ('worker_heartbeats', 'delete', 'purge_expired', false),
  ('copy_minutes', 'select', 'purge_expired', false),
  ('copy_minutes', 'select', 'copy_report', false),
  ('copy_minutes', 'select', 'copy_status', false),
  ('copy_minutes', 'insert', 'copy_report', false),
  ('copy_minutes', 'update', 'copy_report', true),
  ('copy_minutes', 'delete', 'purge_expired', false),
  ('workspace_branding', 'select', 'export_run', false),
  ('workspace_branding', 'select', 'mail_branding', false),
  ('workspace_branding', 'select', 'media_delete', false),
  ('workspace_branding', 'select', 'media_gc_candidates', false),
  ('workspace_branding', 'select', 'media_gc_take', false),
  ('workspace_branding', 'select', 'media_mark_unreferenced', false),
  ('workspace_branding', 'select', 'portal_session', false),
  ('workspace_branding', 'select', 'purge_rows', false),
  ('workspace_branding', 'select', 'share_branding', false),
  ('workspace_branding', 'select', 'workspace_branding_save', false),
  ('workspace_branding', 'insert', 'workspace_branding_save', false),
  ('workspace_branding', 'update', 'workspace_branding_save', true),
  ('workspace_branding', 'delete', 'purge_rows', false),
  ('workspace_key_salts', 'select', 'channel_credentials_reseal_batch', false),
  ('workspace_key_salts', 'select', 'connect_challenge_open_due', false),
  ('workspace_key_salts', 'select', 'connect_link', false),
  ('workspace_key_salts', 'select', 'credential_open', false),
  ('workspace_key_salts', 'select', 'credential_open_revoking', false),
  ('workspace_key_salts', 'select', 'link_shortener_configs_reseal_batch', false),
  ('workspace_key_salts', 'select', 'link_shortener_key_open', false),
  ('workspace_key_salts', 'select', 'notification_target_open', false),
  ('workspace_key_salts', 'select', 'notification_targets_reseal_batch', false),
  ('workspace_key_salts', 'select', 'purge_rows', false),
  ('workspace_key_salts', 'select', 'workspace_salt_ensure', false),
  ('workspace_key_salts', 'insert', 'connect_link', false),
  ('workspace_key_salts', 'insert', 'workspace_salt_ensure', false),
  ('workspace_key_salts', 'delete', 'purge_rows', false),
  ('workspace_members', 'select', 'allocate_queue_slot', false),
  ('workspace_members', 'select', 'api_rank', false),
  ('workspace_members', 'select', 'approval_core', false),
  ('workspace_members', 'select', 'approval_policy_deactivate', false),
  ('workspace_members', 'select', 'approval_policy_save', false),
  ('workspace_members', 'select', 'audit_export_claim', false),
  ('workspace_members', 'select', 'audit_export_request', false),
  ('workspace_members', 'select', 'audit_retention_set', false),
  ('workspace_members', 'select', 'campaign_archive', false),
  ('workspace_members', 'select', 'campaign_save', false),
  ('workspace_members', 'select', 'channel_check_begin', false),
  ('workspace_members', 'select', 'channel_connect', false),
  ('workspace_members', 'select', 'channel_disable', false),
  ('workspace_members', 'select', 'channel_disconnect', false),
  ('workspace_members', 'select', 'channel_enable', false),
  ('workspace_members', 'select', 'channel_defaults_set', false),
  ('workspace_members', 'select', 'channel_rename', false),
  ('workspace_members', 'select', 'channel_health_record', false),
  ('workspace_members', 'select', 'comment_create', false),
  ('workspace_members', 'select', 'comment_resolve', false),
  ('workspace_members', 'select', 'comment_visibility', false),
  ('workspace_members', 'select', 'commit_import', false),
  ('workspace_members', 'select', 'confirm_linked_channel', false),
  ('workspace_members', 'select', 'confirming_operations', false),
  ('workspace_members', 'select', 'connect_challenge_put', false),
  ('workspace_members', 'select', 'connect_challenge_renew', false),
  ('workspace_members', 'select', 'connect_challenge_status', false),
  ('workspace_members', 'select', 'connect_challenge_take', false),
  ('workspace_members', 'select', 'connect_link', false),
  ('workspace_members', 'select', 'credential_destroy', false),
  ('workspace_members', 'select', 'credential_open', false),
  ('workspace_members', 'select', 'credential_open_revoking', false),
  ('workspace_members', 'select', 'credential_put', false),
  ('workspace_members', 'select', 'credential_refresh_begin', false),
  ('workspace_members', 'select', 'credential_refresh_commit', false),
  ('workspace_members', 'select', 'credential_refresh_fail', false),
  ('workspace_members', 'select', 'deletion_request', false),
  ('workspace_members', 'select', 'digest_claim', false),
  ('workspace_members', 'select', 'digest_due', false),
  ('workspace_members', 'select', 'digest_state', false),
  ('workspace_members', 'select', 'erasure_apply', false),
  ('workspace_members', 'select', 'erasure_request', false),
  ('workspace_members', 'select', 'evergreen_fill_apply', false),
  ('workspace_members', 'select', 'evergreen_item_add', false),
  ('workspace_members', 'select', 'evergreen_item_remove', false),
  ('workspace_members', 'select', 'evergreen_pool_delete', false),
  ('workspace_members', 'select', 'evergreen_pool_preview', false),
  ('workspace_members', 'select', 'evergreen_pool_save', false),
  ('workspace_members', 'select', 'evergreen_pools_page', false),
  ('workspace_members', 'select', 'export_request', false),
  ('workspace_members', 'select', 'export_run', false),
  ('workspace_members', 'select', 'first_post_confirmed', false),
  ('workspace_members', 'select', 'hashtag_group_delete', false),
  ('workspace_members', 'select', 'hashtag_group_save', false),
  ('workspace_members', 'select', 'idea_delete', false),
  ('workspace_members', 'select', 'idea_link', false),
  ('workspace_members', 'select', 'idea_save', false),
  ('workspace_members', 'select', 'import_cancel', false),
  ('workspace_members', 'select', 'import_commit_request', false),
  ('workspace_members', 'select', 'import_fetch_begin', false),
  ('workspace_members', 'select', 'import_media_register', false),
  ('workspace_members', 'select', 'import_row_edit', false),
  ('workspace_members', 'select', 'import_rows_set', false),
  ('workspace_members', 'select', 'import_stage', false),
  ('workspace_members', 'select', 'import_validate_request', false),
  ('workspace_members', 'select', 'instance_admin', false),
  ('workspace_members', 'select', 'instance_app_get', false),
  ('workspace_members', 'select', 'instance_app_put', false),
  ('workspace_members', 'select', 'invitation_accept', false),
  ('workspace_members', 'select', 'invitation_peek', false),
  ('workspace_members', 'select', 'invitation_create', false),
  ('workspace_members', 'select', 'invitation_revoke', false),
  ('workspace_members', 'select', 'label_delete', false),
  ('workspace_members', 'select', 'label_save', false),
  ('workspace_members', 'select', 'link_shortener_config_delete', false),
  ('workspace_members', 'select', 'link_shortener_config_put', false),
  ('workspace_members', 'select', 'link_shortener_key_open', false),
  ('workspace_members', 'select', 'media_advance', false),
  ('workspace_members', 'select', 'media_delete', false),
  ('workspace_members', 'select', 'media_derivative_put', false),
  ('workspace_members', 'select', 'media_mark_uploaded', false),
  ('workspace_members', 'select', 'media_object_removed', false),
  ('workspace_members', 'select', 'media_register', false),
  ('workspace_members', 'select', 'media_set_metadata', false),
  ('workspace_members', 'select', 'media_set_multipart', false),
  ('workspace_members', 'select', 'member_directory', false),
  ('workspace_members', 'select', 'member_remove', false),
  ('workspace_members', 'select', 'member_needs_approval_set', false),
  ('workspace_members', 'select', 'member_role_set', false),
  ('workspace_members', 'select', 'mention_cache_put', false),
  ('workspace_members', 'select', 'my_workspaces', false),
  ('workspace_members', 'select', 'notice_candidates', false),
  ('workspace_members', 'select', 'notice_create', false),
  ('workspace_members', 'select', 'notice_recipients', false),
  ('workspace_members', 'select', 'notification_delivery_claim', false),
  ('workspace_members', 'select', 'notification_delivery_mark', false),
  ('workspace_members', 'select', 'notification_events_after', false),
  ('workspace_members', 'select', 'notification_fan_out', false),
  ('workspace_members', 'select', 'notification_mark_read', false),
  ('workspace_members', 'select', 'notification_preference_set', false),
  ('workspace_members', 'select', 'notification_preferences_read', false),
  ('workspace_members', 'select', 'notification_target_delete', false),
  ('workspace_members', 'select', 'notification_target_open', false),
  ('workspace_members', 'select', 'notification_target_save', false),
  ('workspace_members', 'select', 'oauth_flow_put', false),
  ('workspace_members', 'select', 'oauth_flow_take', false),
  ('workspace_members', 'select', 'operation_cancel', false),
  ('workspace_members', 'select', 'operation_transition', false),
  ('workspace_members', 'select', 'organization_member_remove', false),
  ('workspace_members', 'select', 'pause_queue', false),
  ('workspace_members', 'select', 'personal_organizations', false),
  ('workspace_members', 'select', 'portal_contact_add', false),
  ('workspace_members', 'select', 'portal_grant_admin', false),
  ('workspace_members', 'select', 'post_autosave', false),
  ('workspace_members', 'select', 'post_campaign_set', false),
  ('workspace_members', 'select', 'post_create', false),
  ('workspace_members', 'select', 'post_delete', false),
  ('workspace_members', 'select', 'post_edit', false),
  ('workspace_members', 'select', 'post_labels_set', false),
  ('workspace_members', 'select', 'post_reschedule', false),
  ('workspace_members', 'select', 'post_restore', false),
  ('workspace_members', 'select', 'post_save', false),
  ('workspace_members', 'select', 'post_schedule', false),
  ('workspace_members', 'select', 'post_unschedule', false),
  ('workspace_members', 'select', 'provider_app_ensure', false),
  ('workspace_members', 'select', 'purge_expired', false),
  ('workspace_members', 'select', 'purge_rows', false),
  ('workspace_members', 'select', 'queue_delete', false),
  ('workspace_members', 'select', 'queue_save', false),
  ('workspace_members', 'select', 'record_evidence', false),
  ('workspace_members', 'select', 'record_feed_items', false),
  ('workspace_members', 'select', 'recurrence_delete', false),
  ('workspace_members', 'select', 'recurrence_expand_apply', false),
  ('workspace_members', 'select', 'recurrence_pause', false),
  ('workspace_members', 'select', 'recurrence_resume', false),
  ('workspace_members', 'select', 'recurrence_save', false),
  ('workspace_members', 'select', 'replay_ownerless', false),
  ('workspace_members', 'select', 'resolve_operation', false),
  ('workspace_members', 'select', 'resolve_workspace_access', false),
  ('workspace_members', 'select', 'resume_queue', false),
  ('workspace_members', 'select', 'role_archive', false),
  ('workspace_members', 'select', 'role_create', false),
  ('workspace_members', 'select', 'role_update', false),
  ('workspace_members', 'select', 'rss_feed_delete', false),
  ('workspace_members', 'select', 'rss_feed_pause', false),
  ('workspace_members', 'select', 'rss_feed_resume', false),
  ('workspace_members', 'select', 'rss_feed_save', false),
  ('workspace_members', 'select', 'share_admin', false),
  ('workspace_members', 'select', 'short_link_record', false),
  ('workspace_members', 'select', 'snippet_delete', false),
  ('workspace_members', 'select', 'snippet_save', false),
  ('workspace_members', 'select', 'template_delete', false),
  ('workspace_members', 'select', 'template_save', false),
  ('workspace_members', 'select', 'user_export_read', false),
  ('workspace_members', 'select', 'utm_preset_delete', false),
  ('workspace_members', 'select', 'utm_preset_save', false),
  ('workspace_members', 'select', 'workspace_archive', false),
  ('workspace_members', 'select', 'workspace_avatar_set', false),
  ('workspace_members', 'select', 'workspace_branding_save', false),
  ('workspace_members', 'select', 'workspace_create', false),
  ('workspace_members', 'select', 'workspace_owner_guard', false),
  ('workspace_members', 'select', 'workspace_salt_ensure', false),
  ('workspace_members', 'select', 'workspace_unarchive', false),
  ('workspace_members', 'insert', 'invitation_accept', false),
  ('workspace_members', 'insert', 'workspace_create', false),
  ('workspace_members', 'update', 'member_needs_approval_set', true),
  ('workspace_members', 'update', 'member_role_set', true),
  ('workspace_members', 'delete', 'erasure_apply', false),
  ('workspace_members', 'delete', 'member_remove', false),
  ('workspace_members', 'delete', 'organization_member_remove', false),
  ('workspace_members', 'delete', 'purge_rows', false),
  ('workspaces', 'select', 'activation_metrics', false),
  ('workspaces', 'select', 'admit_due_targets', false),
  ('workspaces', 'select', 'allocate_queue_slot', false),
  ('workspaces', 'select', 'api_rank', false),
  ('workspaces', 'select', 'approval_core', false),
  ('workspaces', 'select', 'approval_policy_deactivate', false),
  ('workspaces', 'select', 'approval_policy_save', false),
  ('workspaces', 'select', 'audit_export_claim', false),
  ('workspaces', 'select', 'audit_export_request', false),
  ('workspaces', 'select', 'audit_org_log', false),
  ('workspaces', 'select', 'audit_retention', false),
  ('workspaces', 'select', 'audit_retention_set', false),
  ('workspaces', 'select', 'campaign_archive', false),
  ('workspaces', 'select', 'campaign_save', false),
  ('workspaces', 'select', 'channel_check_begin', false),
  ('workspaces', 'select', 'channel_connect', false),
  ('workspaces', 'select', 'channel_disable', false),
  ('workspaces', 'select', 'channel_disconnect', false),
  ('workspaces', 'select', 'channel_enable', false),
  ('workspaces', 'select', 'channel_defaults_set', false),
  ('workspaces', 'select', 'channel_rename', false),
  ('workspaces', 'select', 'channel_health_record', false),
  ('workspaces', 'select', 'channel_revoke_confirmed', false),
  ('workspaces', 'select', 'channels_expire_tokens', false),
  ('workspaces', 'select', 'claim_operations', false),
  ('workspaces', 'select', 'comment_create', false),
  ('workspaces', 'select', 'comment_resolve', false),
  ('workspaces', 'select', 'comment_visibility', false),
  ('workspaces', 'select', 'commit_import', false),
  ('workspaces', 'select', 'confirm_linked_channel', false),
  ('workspaces', 'select', 'confirmation_candidate', false),
  ('workspaces', 'select', 'confirming_operations', false),
  ('workspaces', 'select', 'connect_challenge_put', false),
  ('workspaces', 'select', 'connect_challenge_renew', false),
  ('workspaces', 'select', 'connect_challenge_status', false),
  ('workspaces', 'select', 'connect_challenge_take', false),
  ('workspaces', 'select', 'connect_link', false),
  ('workspaces', 'select', 'credential_destroy', false),
  ('workspaces', 'select', 'credential_open', false),
  ('workspaces', 'select', 'credential_open_revoking', false),
  ('workspaces', 'select', 'credential_put', false),
  ('workspaces', 'select', 'credential_refresh_begin', false),
  ('workspaces', 'select', 'credential_refresh_commit', false),
  ('workspaces', 'select', 'credential_refresh_fail', false),
  ('workspaces', 'select', 'deletion_request', false),
  ('workspaces', 'select', 'digest_due', false),
  ('workspaces', 'select', 'erasure_apply', false),
  ('workspaces', 'select', 'erasure_request', false),
  ('workspaces', 'select', 'evergreen_fill_apply', false),
  ('workspaces', 'select', 'evergreen_pool_preview', false),
  ('workspaces', 'select', 'evergreen_pool_save', false),
  ('workspaces', 'select', 'evergreen_pools_page', false),
  ('workspaces', 'select', 'export_request', false),
  ('workspaces', 'select', 'export_run', false),
  ('workspaces', 'select', 'first_post_confirmed', false),
  ('workspaces', 'select', 'hashtag_group_delete', false),
  ('workspaces', 'select', 'hashtag_group_save', false),
  ('workspaces', 'select', 'idea_delete', false),
  ('workspaces', 'select', 'idea_link', false),
  ('workspaces', 'select', 'idea_save', false),
  ('workspaces', 'select', 'import_cancel', false),
  ('workspaces', 'select', 'import_commit_request', false),
  ('workspaces', 'select', 'import_fetch_begin', false),
  ('workspaces', 'select', 'import_media_register', false),
  ('workspaces', 'select', 'import_row_edit', false),
  ('workspaces', 'select', 'import_rows_set', false),
  ('workspaces', 'select', 'import_stage', false),
  ('workspaces', 'select', 'import_validate_request', false),
  ('workspaces', 'select', 'instance_admin', false),
  ('workspaces', 'select', 'instance_app_get', false),
  ('workspaces', 'select', 'instance_app_put', false),
  ('workspaces', 'select', 'invitation_accept', false),
  ('workspaces', 'select', 'invitation_peek', false),
  ('workspaces', 'select', 'invitation_create', false),
  ('workspaces', 'select', 'invitation_revoke', false),
  ('workspaces', 'select', 'label_delete', false),
  ('workspaces', 'select', 'label_save', false),
  ('workspaces', 'select', 'link_shortener_config_delete', false),
  ('workspaces', 'select', 'link_shortener_config_put', false),
  ('workspaces', 'select', 'link_shortener_key_open', false),
  ('workspaces', 'select', 'mail_branding', false),
  ('workspaces', 'select', 'mail_sender_refused', false),
  ('workspaces', 'select', 'media_advance', false),
  ('workspaces', 'select', 'media_delete', false),
  ('workspaces', 'select', 'media_derivative_put', false),
  ('workspaces', 'select', 'media_gc_candidates', false),
  ('workspaces', 'select', 'media_gc_take', false),
  ('workspaces', 'select', 'media_mark_unreferenced', false),
  ('workspaces', 'select', 'media_mark_uploaded', false),
  ('workspaces', 'select', 'media_object_removed', false),
  ('workspaces', 'select', 'media_register', false),
  ('workspaces', 'select', 'media_set_metadata', false),
  ('workspaces', 'select', 'media_set_multipart', false),
  ('workspaces', 'select', 'member_remove', false),
  ('workspaces', 'select', 'member_needs_approval_set', false),
  ('workspaces', 'select', 'member_role_set', false),
  ('workspaces', 'select', 'mention_cache_put', false),
  ('workspaces', 'select', 'my_workspaces', false),
  ('workspaces', 'select', 'notice_candidates', false),
  ('workspaces', 'select', 'notice_create', false),
  ('workspaces', 'select', 'notice_recipients', false),
  ('workspaces', 'select', 'notification_delivery_claim', false),
  ('workspaces', 'select', 'notification_delivery_mark', false),
  ('workspaces', 'select', 'notification_fan_out', false),
  ('workspaces', 'select', 'notification_target_delete', false),
  ('workspaces', 'select', 'notification_target_open', false),
  ('workspaces', 'select', 'notification_target_save', false),
  ('workspaces', 'select', 'oauth_flow_put', false),
  ('workspaces', 'select', 'oauth_flow_take', false),
  ('workspaces', 'select', 'operation_cancel', false),
  ('workspaces', 'select', 'operation_transition', false),
  ('workspaces', 'select', 'organization_branding_save', false),
  ('workspaces', 'select', 'organization_member_remove', false),
  ('workspaces', 'select', 'pause_queue', false),
  ('workspaces', 'select', 'personal_organizations', false),
  ('workspaces', 'select', 'portal_contact_add', false),
  ('workspaces', 'select', 'portal_context', false),
  ('workspaces', 'select', 'portal_grant_admin', false),
  ('workspaces', 'select', 'portal_open', false),
  ('workspaces', 'select', 'portal_session', false),
  ('workspaces', 'select', 'post_autosave', false),
  ('workspaces', 'select', 'post_campaign_set', false),
  ('workspaces', 'select', 'post_create', false),
  ('workspaces', 'select', 'post_delete', false),
  ('workspaces', 'select', 'post_edit', false),
  ('workspaces', 'select', 'post_labels_set', false),
  ('workspaces', 'select', 'post_reschedule', false),
  ('workspaces', 'select', 'post_restore', false),
  ('workspaces', 'select', 'post_save', false),
  ('workspaces', 'select', 'post_schedule', false),
  ('workspaces', 'select', 'post_unschedule', false),
  ('workspaces', 'select', 'provider_app_ensure', false),
  ('workspaces', 'select', 'purge_expired', false),
  ('workspaces', 'select', 'purge_rows', false),
  ('workspaces', 'select', 'queue_delete', false),
  ('workspaces', 'select', 'queue_save', false),
  ('workspaces', 'select', 'record_evidence', false),
  ('workspaces', 'select', 'record_feed_items', false),
  ('workspaces', 'select', 'recurrence_delete', false),
  ('workspaces', 'select', 'recurrence_expand_apply', false),
  ('workspaces', 'select', 'recurrence_pause', false),
  ('workspaces', 'select', 'recurrence_resume', false),
  ('workspaces', 'select', 'recurrence_rules_page', false),
  ('workspaces', 'select', 'recurrence_save', false),
  ('workspaces', 'select', 'replay_ownerless', false),
  ('workspaces', 'select', 'resolve_operation', false),
  ('workspaces', 'select', 'resolve_workspace_access', false),
  ('workspaces', 'select', 'resume_queue', false),
  ('workspaces', 'select', 'role_archive', false),
  ('workspaces', 'select', 'role_create', false),
  ('workspaces', 'select', 'role_update', false),
  ('workspaces', 'select', 'rss_feed_delete', false),
  ('workspaces', 'select', 'rss_feed_pause', false),
  ('workspaces', 'select', 'rss_feed_resume', false),
  ('workspaces', 'select', 'rss_feed_save', false),
  ('workspaces', 'select', 'rss_feeds_claim', false),
  ('workspaces', 'select', 'share_admin', false),
  ('workspaces', 'select', 'share_branding', false),
  ('workspaces', 'select', 'share_context', false),
  ('workspaces', 'select', 'share_open', false),
  ('workspaces', 'select', 'share_session', false),
  ('workspaces', 'select', 'short_link_record', false),
  ('workspaces', 'select', 'snippet_delete', false),
  ('workspaces', 'select', 'snippet_save', false),
  ('workspaces', 'select', 'template_delete', false),
  ('workspaces', 'select', 'template_save', false),
  ('workspaces', 'select', 'utm_preset_delete', false),
  ('workspaces', 'select', 'utm_preset_save', false),
  ('workspaces', 'select', 'workspace_archive', false),
  ('workspaces', 'select', 'sso_membership_apply', false),
  ('workspaces', 'select', 'workspace_avatar_set', false),
  ('workspaces', 'select', 'workspace_branding_save', false),
  ('workspaces', 'select', 'workspace_create', false),
  ('workspaces', 'select', 'workspace_owner_guard', false),
  ('workspaces', 'select', 'workspace_salt_ensure', false),
  ('workspaces', 'select', 'workspace_unarchive', false),
  ('workspaces', 'select', 'zone_recompute_apply', false),
  ('workspaces', 'select', 'zone_recompute_candidates', false),
  ('workspaces', 'insert', 'workspace_create', false),
  ('workspaces', 'update', 'approval_policy_deactivate', true),
  ('workspaces', 'update', 'approval_policy_save', true),
  ('workspaces', 'update', 'audit_export_request', true),
  ('workspaces', 'update', 'audit_retention_set', true),
  ('workspaces', 'update', 'campaign_save', true),
  ('workspaces', 'update', 'channel_disable', true),
  ('workspaces', 'update', 'channel_disconnect', true),
  ('workspaces', 'update', 'channel_enable', true),
  ('workspaces', 'update', 'deletion_request', true),
  ('workspaces', 'update', 'erasure_request', true),
  ('workspaces', 'update', 'evergreen_pool_save', true),
  ('workspaces', 'update', 'export_request', true),
  ('workspaces', 'update', 'hashtag_group_save', true),
  ('workspaces', 'update', 'idea_save', true),
  ('workspaces', 'update', 'import_media_register', true),
  ('workspaces', 'update', 'import_stage', true),
  ('workspaces', 'update', 'instance_admin', false),
  ('workspaces', 'update', 'invitation_accept', false),
  ('workspaces', 'update', 'invitation_create', false),
  ('workspaces', 'update', 'invitation_revoke', false),
  ('workspaces', 'update', 'label_save', true),
  ('workspaces', 'update', 'media_register', true),
  ('workspaces', 'update', 'member_remove', false),
  ('workspaces', 'update', 'member_needs_approval_set', false),
  ('workspaces', 'update', 'member_role_set', false),
  ('workspaces', 'update', 'notification_target_save', true),
  ('workspaces', 'update', 'organization_member_remove', true),
  ('workspaces', 'update', 'purge_rows', true),
  ('workspaces', 'update', 'queue_save', true),
  ('workspaces', 'update', 'recurrence_save', true),
  ('workspaces', 'update', 'role_archive', true),
  ('workspaces', 'update', 'role_create', true),
  ('workspaces', 'update', 'role_update', true),
  ('workspaces', 'update', 'rss_feed_save', true),
  ('workspaces', 'update', 'snippet_save', true),
  ('workspaces', 'update', 'template_save', true),
  ('workspaces', 'update', 'utm_preset_save', true),
  ('workspaces', 'update', 'workspace_archive', true),
  ('workspaces', 'update', 'workspace_avatar_set', true),
  ('workspaces', 'update', 'workspace_branding_save', true),
  ('workspaces', 'update', 'workspace_unarchive', true),
  ('workspaces', 'delete', 'purge_rows', false),
  ('zone_rule_state', 'select', 'zone_rule_state_read', false),
  ('zone_rule_state', 'select', 'zone_rule_state_write', false),
  ('zone_rule_state', 'insert', 'zone_rule_state_write', false),
  ('zone_rule_state', 'update', 'zone_rule_state_write', true);

-- API keys: the purposes that read who may do what in a workspace, lock it, or touch the key tables.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', p.name, false
    FROM unnest(ARRAY['workspace_members', 'workspaces', 'roles', 'organization_members']) AS t (name)
    CROSS JOIN unnest(ARRAY['create_api_key', 'revoke_api_key', 'reassign_api_key', 'lookup_api_key',
      'api_keys_revoke_orphaned', 'api_key_list']) AS p (name)
  UNION ALL
  SELECT t.name, c.name, p.name, false
    FROM unnest(ARRAY['organizations', 'workspaces']) AS t (name)
    CROSS JOIN unnest(ARRAY['select', 'update']) AS c (name)
    CROSS JOIN unnest(ARRAY['create_api_key', 'reassign_api_key']) AS p (name)
  UNION ALL
  SELECT 'api_keys', 'select', p.name, false
    FROM unnest(ARRAY['create_api_key', 'revoke_api_key', 'reassign_api_key', 'lookup_api_key',
      'api_keys_revoke_orphaned', 'api_keys_revoke_all', 'api_rank', 'resolve_workspace_access',
      'api_key_list', 'purge_expired', 'purge_rows', 'approval_core']) AS p (name)
  UNION ALL
  SELECT 'api_keys', 'update', p.name, true
    FROM unnest(ARRAY['revoke_api_key', 'reassign_api_key', 'lookup_api_key', 'api_keys_revoke_orphaned',
      'api_keys_revoke_all', 'purge_rows']) AS p (name)
  UNION ALL
  SELECT 'api_keys', 'delete', p.name, false FROM unnest(ARRAY['purge_expired', 'purge_rows']) AS p (name)
  UNION ALL
  SELECT 'api_keys', 'insert', 'create_api_key', false
  UNION ALL
  SELECT 'api_key_workspaces', 'select', p.name, false
    FROM unnest(ARRAY['create_api_key', 'revoke_api_key', 'reassign_api_key', 'lookup_api_key',
      'api_keys_revoke_orphaned', 'api_rank', 'resolve_workspace_access', 'api_key_list', 'purge_rows']) AS p (name)
  UNION ALL
  SELECT 'api_key_workspaces', 'insert', 'create_api_key', false
  UNION ALL
  SELECT 'api_key_workspaces', 'delete', 'purge_rows', false
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- OAuth grants: the purposes that read who may do what for a grant, and the ones that write the grant table.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', p.name, false
    FROM unnest(ARRAY['workspace_members', 'workspaces', 'roles', 'organization_members']) AS t (name)
    CROSS JOIN unnest(ARRAY['grant_workspace_consent', 'revoke_oauth_grant', 'oauth_access',
      'oauth_grant_workspaces', 'connected_apps_list', 'oauth_client_reach', 'oauth_grant_scopes_set']) AS p (name)
  UNION ALL
  SELECT 'workspaces', 'select', p.name, false
    FROM unnest(ARRAY['revoke_member_oauth_grants', 'revoke_oauth_client_grants']) AS p (name)
  UNION ALL
  SELECT 'oauth_workspace_grants', 'select', p.name, false
    FROM unnest(ARRAY['grant_workspace_consent', 'revoke_oauth_grant', 'revoke_oauth_client_grants',
      'revoke_member_oauth_grants', 'oauth_tokens_end', 'oauth_access', 'oauth_grant_workspaces', 'api_rank',
      'resolve_workspace_access', 'purge_rows', 'connected_apps_list', 'approval_core', 'oauth_client_reach',
      'post_create', 'oauth_grant_used', 'oauth_grant_scopes_set']) AS p (name)
  UNION ALL
  SELECT 'oauth_workspace_grants', 'insert', 'grant_workspace_consent', false
  UNION ALL
  SELECT 'oauth_workspace_grants', 'update', p.name, true
    FROM unnest(ARRAY['grant_workspace_consent', 'revoke_oauth_grant', 'revoke_oauth_client_grants',
      'revoke_member_oauth_grants', 'oauth_access', 'oauth_grant_used', 'oauth_grant_scopes_set', 'purge_rows'])
      AS p (name)
  UNION ALL
  SELECT 'oauth_workspace_grants', 'delete', p.name, false
    FROM unnest(ARRAY['purge_rows', 'purge_expired']) AS p (name)
  UNION ALL
  SELECT 'oauth_workspace_grants', 'select', 'purge_expired', false
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- Third-party apps: who may manage them in a workspace, the workspace lock, and the grants an app's removal ends.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', p.name, false
    FROM unnest(ARRAY['workspace_members', 'workspaces', 'roles', 'organization_members']) AS t (name)
    CROSS JOIN unnest(ARRAY['oauth_app_reserve', 'oauth_app_claim', 'oauth_app_list', 'oauth_app_rename',
      'oauth_app_delete']) AS p (name)
  UNION ALL
  SELECT t.name, c.name, p.name, false
    FROM unnest(ARRAY['organizations', 'workspaces']) AS t (name)
    CROSS JOIN unnest(ARRAY['select', 'update']) AS c (name)
    CROSS JOIN unnest(ARRAY['oauth_app_reserve', 'oauth_app_claim', 'oauth_app_rename', 'oauth_app_delete']) AS p (name)
  UNION ALL
  SELECT 'oauth_workspace_grants', 'select', p.name, false
    FROM unnest(ARRAY['oauth_app_list', 'oauth_app_delete']) AS p (name)
  UNION ALL
  SELECT 'oauth_workspace_grants', 'update', 'oauth_app_delete', true
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The request log of a workspace: who may read it, its rows, and the names of the keys and apps in them.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', 'request_log_list', false
    FROM unnest(ARRAY['api_key_workspaces', 'api_keys', 'api_request_log', 'oauth_workspace_grants',
      'organization_members', 'roles', 'workspace_members', 'workspaces']) AS t (name)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- What an upload link is for: the link, its file, and whether the person behind its key or app still may upload.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', 'media_upload_link_read', false
    FROM unnest(ARRAY['api_key_workspaces', 'api_keys', 'media_assets', 'media_upload_links', 'media_uploads',
      'oauth_workspace_grants', 'organization_members', 'roles', 'workspace_members', 'workspaces']) AS t (name)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The activity of a post: who may read the post, what happened to it, and the names of who did it.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', 'post_activity', false
    FROM unnest(ARRAY['api_key_workspaces', 'api_keys', 'approval_requests', 'audit_logs', 'oauth_workspace_grants',
      'operations', 'organization_members', 'organizations', 'portal_contacts', 'post_variants', 'post_versions',
      'posts', 'roles', 'workspace_members', 'workspaces']) AS t (name)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- Naming an Owner from the server's console, and listing the organizations a replay left with none.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('organizations', 'select', 'workspace_owner_set', false),
  ('organizations', 'update', 'workspace_owner_set', false),
  ('roles', 'select', 'workspace_owner_set', false),
  ('workspace_members', 'select', 'workspace_owner_set', false),
  ('workspace_members', 'update', 'workspace_owner_set', true),
  ('workspaces', 'select', 'workspace_owner_set', false),
  ('workspaces', 'update', 'workspace_owner_set', false),
  ('organizations', 'select', 'organization_owner_set', false),
  ('organizations', 'update', 'organization_owner_set', false),
  ('organization_members', 'select', 'organization_owner_set', false),
  ('organization_members', 'update', 'organization_owner_set', true),
  ('organizations', 'select', 'replay_ownerless', false),
  ('organization_members', 'select', 'replay_ownerless', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The person behind an actor: the creator of a key, or the user itself.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('api_keys', 'select', 'acting_user', false),
  ('oauth_workspace_grants', 'select', 'acting_user', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- An upload link reads what its key or grant holds now.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('api_keys', 'select', 'media_upload_link_take', false),
  ('oauth_workspace_grants', 'select', 'media_upload_link_take', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- Discarding a never-published post: who may call, which rows are read, and the soft delete itself.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('operations', 'select', 'post_discard', false),
  ('queue_slot_claims', 'select', 'post_discard', false),
  ('queue_slot_claims', 'delete', 'post_discard', false),
  ('recurrence_rules', 'select', 'post_discard', false),
  ('organization_members', 'select', 'post_discard', false),
  ('post_variants', 'select', 'post_discard', false),
  ('post_variants', 'update', 'post_discard', true),
  ('posts', 'select', 'post_discard', false),
  ('posts', 'update', 'post_discard', true),
  ('roles', 'select', 'post_discard', false),
  ('workspace_members', 'select', 'post_discard', false),
  ('workspaces', 'select', 'post_discard', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- Arranging a queue: who may call, the queue and its slots, and the posts, targets and slot claims that move. No send
-- is cancelled, so the operations are only read.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('operations', 'select', 'queue_arrange', false),
  ('organization_members', 'select', 'queue_arrange', false),
  ('outbox', 'insert', 'queue_arrange', false),
  ('post_variants', 'select', 'queue_arrange', false),
  ('post_variants', 'update', 'queue_arrange', true),
  ('posts', 'select', 'queue_arrange', false),
  ('posts', 'update', 'queue_arrange', true),
  ('queue_slot_claims', 'select', 'queue_arrange', false),
  ('queue_slot_claims', 'insert', 'queue_arrange', false),
  ('queue_slot_claims', 'delete', 'queue_arrange', false),
  ('queue_slots', 'select', 'queue_arrange', false),
  ('queues', 'select', 'queue_arrange', false),
  ('queues', 'update', 'queue_arrange', true),
  ('roles', 'select', 'queue_arrange', false),
  ('workspace_members', 'select', 'queue_arrange', false),
  ('workspaces', 'select', 'queue_arrange', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- A bulk delete and its undo: who may call, the post, its targets, sends and slot, and the record the undo reads.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('operations', 'select', 'post_bulk_discard', false),
  ('operations', 'update', 'post_bulk_discard', true),
  ('organization_members', 'select', 'post_bulk_discard', false),
  ('outbox', 'insert', 'post_bulk_discard', false),
  ('post_undo', 'select', 'post_bulk_discard', false),
  ('post_undo', 'insert', 'post_bulk_discard', false),
  ('post_undo', 'update', 'post_bulk_discard', true),
  ('post_variants', 'select', 'post_bulk_discard', false),
  ('post_variants', 'update', 'post_bulk_discard', true),
  ('posts', 'select', 'post_bulk_discard', false),
  ('posts', 'update', 'post_bulk_discard', true),
  ('queue_slot_claims', 'select', 'post_bulk_discard', false),
  ('queue_slot_claims', 'delete', 'post_bulk_discard', false),
  ('recurrence_rules', 'select', 'post_bulk_discard', false),
  ('roles', 'select', 'post_bulk_discard', false),
  ('workspace_members', 'select', 'post_bulk_discard', false),
  ('workspaces', 'select', 'post_bulk_discard', false),
  ('organization_members', 'select', 'post_undiscard', false),
  ('outbox', 'insert', 'post_undiscard', false),
  ('post_undo', 'select', 'post_undiscard', false),
  ('post_undo', 'update', 'post_undiscard', true),
  ('post_undo', 'delete', 'post_undiscard', false),
  ('post_variants', 'select', 'post_undiscard', false),
  ('post_variants', 'update', 'post_undiscard', true),
  ('posts', 'select', 'post_undiscard', false),
  ('posts', 'update', 'post_undiscard', true),
  ('queue_slot_claims', 'select', 'post_undiscard', false),
  ('queue_slot_claims', 'insert', 'post_undiscard', false),
  ('queues', 'select', 'post_undiscard', false),
  ('queues', 'update', 'post_undiscard', true),
  ('roles', 'select', 'post_undiscard', false),
  ('workspace_members', 'select', 'post_undiscard', false),
  ('workspaces', 'select', 'post_undiscard', false),
  ('post_undo', 'select', 'purge_expired', false),
  ('post_undo', 'delete', 'purge_expired', false),
  ('post_undo', 'select', 'purge_rows', false),
  ('post_undo', 'delete', 'purge_rows', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- Resuming the unpublished parts of a partially published target: who may call, which rows are read and locked, and
-- the one operation inserted for each partial variant.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('channels', 'select', 'resume_target_parts', false),
  ('channels', 'update', 'resume_target_parts', true),
  ('operations', 'select', 'resume_target_parts', false),
  ('operations', 'insert', 'resume_target_parts', false),
  ('organization_members', 'select', 'resume_target_parts', false),
  ('outbox', 'insert', 'resume_target_parts', false),
  ('post_variants', 'select', 'resume_target_parts', false),
  ('post_variants', 'update', 'resume_target_parts', true),
  ('post_versions', 'select', 'resume_target_parts', false),
  ('post_versions', 'select', 'resolve_operation', false),
  ('posts', 'select', 'resume_target_parts', false),
  ('posts', 'update', 'resume_target_parts', true),
  ('roles', 'select', 'resume_target_parts', false),
  ('workspace_members', 'select', 'resume_target_parts', false),
  ('workspaces', 'select', 'resume_target_parts', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- A client's hold: the request, decision and review item that allow it, the rows it locks, marks and cancels, the note
-- and the announcement of the cancelled send.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('approval_decisions', 'select', 'portal_hold', false),
  ('approval_requests', 'select', 'portal_hold', false),
  ('client_review_items', 'select', 'portal_hold', false),
  ('content_comments', 'insert', 'portal_hold', false),
  ('operations', 'select', 'portal_hold', false),
  ('operations', 'update', 'portal_hold', true),
  ('outbox', 'insert', 'portal_hold', false),
  ('post_variants', 'select', 'portal_hold', false),
  ('post_variants', 'update', 'portal_hold', true),
  ('posts', 'select', 'portal_hold', false),
  ('posts', 'update', 'portal_hold', true),
  ('workspaces', 'select', 'portal_hold', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- Editing and deleting a comment: the row itself and the caller's seat.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.table_name, t.command, p.purpose, t.check_allowed
    FROM (VALUES ('content_comments', 'select', false), ('content_comments', 'update', true),
        ('organization_members', 'select', false), ('roles', 'select', false), ('workspace_members', 'select', false),
        ('workspaces', 'select', false)) AS t(table_name, command, check_allowed)
    CROSS JOIN (VALUES ('comment_edit'), ('comment_delete')) AS p(purpose)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- Releasing a held post: who may, the post and its held variants, the two versions compared and the live approvals.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('approval_grants', 'select', 'post_release', false),
  ('organization_members', 'select', 'post_release', false),
  ('post_variants', 'select', 'post_release', false),
  ('post_variants', 'update', 'post_release', true),
  ('post_versions', 'select', 'post_release', false),
  ('posts', 'select', 'post_release', false),
  ('posts', 'update', 'post_release', false),
  ('roles', 'select', 'post_release', false),
  ('workspace_members', 'select', 'post_release', false),
  ('workspaces', 'select', 'post_release', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- A renewed portal link reads what its contact approved and whether it is still to be sent.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('approval_decisions', 'select', 'portal_grant_admin', false),
  ('post_variants', 'select', 'portal_grant_admin', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The switch of copied review links and what turning it off ends, the maker's right behind such a link, and the lock a
-- make takes on the switch: a row lock needs the update policy to admit the row, though nothing is written.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', 'portal_handed_links_set', false
    FROM unnest(ARRAY['organizations', 'workspaces', 'workspace_members', 'roles', 'organization_members',
      'approval_policies', 'portal_contacts', 'portal_grants', 'client_review_items']) AS t (name)
  UNION ALL
  SELECT t.name, 'update', 'portal_handed_links_set', true
    FROM unnest(ARRAY['organizations', 'workspaces', 'approval_policies', 'portal_contacts', 'portal_grants',
      'client_review_items']) AS t (name)
  UNION ALL
  SELECT t.name, 'select', 'portal_maker', false
    FROM unnest(ARRAY['workspaces', 'workspace_members', 'roles', 'organization_members']) AS t (name)
  UNION ALL
  SELECT 'workspaces', 'update', 'portal_grant_admin', false
  UNION ALL
  SELECT t.name, 'select', 'account_handover', false
    FROM unnest(ARRAY['portal_contacts', 'portal_grants', 'client_review_items', 'share_links']) AS t (name)
  UNION ALL
  SELECT t.name, 'update', 'account_handover', t.name <> 'portal_contacts'
    FROM unnest(ARRAY['portal_contacts', 'portal_grants', 'client_review_items', 'share_links']) AS t (name)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The workspace notes and the workspace expiry check: the rows each reads and writes.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', p.name, false
    FROM unnest(ARRAY['workspace_members', 'workspaces', 'roles', 'organization_members']) AS t (name)
    CROSS JOIN unnest(ARRAY['workspace_notes_save', 'workspace_channels_expiring']) AS p (name)
  UNION ALL
  SELECT t.name, 'select', 'workspace_channels_expiring', false
    FROM unnest(ARRAY['channels', 'channel_credentials']) AS t (name)
  UNION ALL
  SELECT 'workspace_notes', 'select', p.name, false
    FROM unnest(ARRAY['workspace_notes_save', 'export_run', 'purge_rows']) AS p (name)
  UNION ALL
  SELECT 'workspace_notes', 'insert', 'workspace_notes_save', false
  UNION ALL
  SELECT 'workspace_notes', 'update', 'workspace_notes_save', true
  UNION ALL
  SELECT 'workspace_notes', 'delete', 'purge_rows', false
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- Agent policies and the daily budget counters: read by the approval core and the gate, written by the policy purpose.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT 'agent_policies', 'select', p.name, false
    FROM unnest(ARRAY['approval_core', 'agent_policy', 'export_run', 'purge_rows', 'oauth_client_reach']) AS p (name)
  UNION ALL
  SELECT 'agent_policies', 'insert', 'agent_policy', false
  UNION ALL
  SELECT 'agent_policies', 'update', p.name, true FROM unnest(ARRAY['approval_core', 'agent_policy']) AS p (name)
  UNION ALL
  SELECT 'agent_policies', 'delete', 'purge_rows', false
  UNION ALL
  SELECT 'agent_budget_counters', 'select', p.name, false
    FROM unnest(ARRAY['approval_core', 'purge_rows', 'purge_expired']) AS p (name)
  UNION ALL
  SELECT 'agent_budget_counters', 'insert', 'approval_core', false
  UNION ALL
  SELECT 'agent_budget_counters', 'update', 'approval_core', true
  UNION ALL
  SELECT 'agent_budget_counters', 'delete', p.name, false FROM unnest(ARRAY['purge_rows', 'purge_expired']) AS p (name)
  UNION ALL
  SELECT 'agent_post_units', 'select', p.name, false
    FROM unnest(ARRAY['approval_core', 'purge_rows', 'recurrence_delete', 'recurrence_pause', 'recurrence_save']) AS p (name)
  UNION ALL
  SELECT 'agent_post_units', 'insert', 'approval_core', false
  UNION ALL
  SELECT 'agent_post_units', 'delete', p.name, false FROM unnest(ARRAY['approval_core', 'purge_rows']) AS p (name)
  UNION ALL
  SELECT 'queue_slot_claims', 'update', 'approval_core', true
  UNION ALL
  SELECT t.name, 'select', 'agent_policy', false
    FROM unnest(ARRAY['workspace_members', 'workspaces', 'roles', 'organization_members', 'api_keys',
      'oauth_workspace_grants', 'agent_budget_counters', 'approval_policies']) AS t (name)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The approval page says what would hold a send: a paused queue, or a file that is not ready.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', 'approval_core', false
    FROM unnest(ARRAY['queues', 'media_assets', 'media_derivatives']) AS t (name)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The person behind each agent: written where a key or a grant is made or changes hands, read to name who acts.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT 'agent_people', 'select', p.name, false
    FROM unnest(ARRAY['acting_user', 'reassign_api_key', 'restore_access', 'grant_workspace_consent', 'purge_rows'])
      AS p (name)
  UNION ALL
  SELECT 'agent_people', 'insert', p.name, false
    FROM unnest(ARRAY['create_api_key', 'grant_workspace_consent']) AS p (name)
  UNION ALL
  SELECT 'agent_people', 'update', p.name, true FROM unnest(ARRAY['reassign_api_key', 'restore_access']) AS p (name)
  UNION ALL
  SELECT 'agent_people', 'delete', 'purge_rows', false
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The take-over of an account nobody confirmed: it stands aside for an erasure already asked.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('erasure_requests', 'select', 'account_handover', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The change of a sign-in address: the domains it asks about, and what a confirmed change voids.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('organization_sso_domains', 'select', 'email_change_held', false),
  ('erasure_requests', 'select', 'email_change_confirm', false),
  ('invitations', 'select', 'email_change_confirm', false),
  ('invitations', 'update', 'email_change_confirm', true),
  ('organization_invitations', 'select', 'email_change_confirm', false),
  ('organization_invitations', 'update', 'email_change_confirm', true),
  ('email_outbox', 'select', 'email_change_confirm', false),
  ('email_outbox', 'delete', 'email_change_confirm', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The link that makes an instance admin: the command that prints it, its one use, and the admins it reads and adds.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('admin_links', 'select', 'account_handover', false),
  ('admin_links', 'delete', 'account_handover', false),
  ('admin_links', 'select', 'password_written', false),
  ('admin_links', 'delete', 'password_written', false),
  ('admin_links', 'select', 'admin_link_create', false),
  ('admin_links', 'insert', 'admin_link_create', false),
  ('admin_links', 'delete', 'admin_link_create', false),
  ('admin_links', 'select', 'admin_link_claim', false),
  ('admin_links', 'update', 'admin_link_claim', true),
  ('instance_admins', 'select', 'admin_link_claim', false),
  ('admin_links', 'select', 'password_link_create', false),
  ('admin_links', 'insert', 'password_link_create', false),
  ('admin_links', 'update', 'password_link_create', true),
  ('instance_admins', 'select', 'password_link_create', false),
  ('erasure_requests', 'select', 'password_link_create', false),
  ('admin_links', 'select', 'admin_link_release', false),
  ('admin_links', 'update', 'admin_link_release', true),
  ('admin_links', 'select', 'admin_link_spend', false),
  ('admin_links', 'delete', 'admin_link_spend', false),
  ('erasure_requests', 'select', 'admin_link_spend', false),
  ('erasure_requests', 'select', 'instance_admin', false),
  ('admin_links', 'select', 'purge_expired', false),
  ('admin_links', 'delete', 'purge_expired', false),
  ('instance_admins', 'select', 'admin_link_spend', false),
  ('instance_admins', 'insert', 'admin_link_spend', false),
  ('instance_admins', 'select', 'instance_admin_exists', false),
  ('instance_admins', 'select', 'erasure_request', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

-- The one outcome of each published or failed target, which the operator's figures count.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('operations', 'select', 'target_outcomes', false),
  ('operation_attempts', 'select', 'target_outcomes', false),
  ('operation_resolutions', 'select', 'target_outcomes', false),
  ('post_variants', 'select', 'target_outcomes', false),
  ('posts', 'select', 'target_outcomes', false),
  ('operations', 'select', 'publish_figures', false),
  ('operation_attempts', 'select', 'publish_figures', false),
  ('operation_resolutions', 'select', 'publish_figures', false),
  ('post_variants', 'select', 'publish_figures', false),
  ('operations', 'select', 'stuck_figures', false),
  ('operations', 'select', 'overdue_oldest', false),
  ('channels', 'select', 'overdue_oldest', false),
  ('workspaces', 'select', 'overdue_oldest', false),
  ('post_variants', 'select', 'overdue_oldest', false),
  ('posts', 'select', 'overdue_oldest', false),
  ('queues', 'select', 'overdue_oldest', false),
  ('approval_grants', 'select', 'overdue_oldest', false),
  ('post_versions', 'select', 'overdue_oldest', false),
  ('media_assets', 'select', 'overdue_oldest', false),
  ('media_derivatives', 'select', 'overdue_oldest', false),
  ('copy_minutes', 'select', 'request_figures', false),
  ('email_outbox', 'select', 'work_figures', false),
  ('webhook_deliveries', 'select', 'work_figures', false),
  ('media_assets', 'select', 'work_figures', false),
  ('channels', 'select', 'work_figures', false),
  ('media_assets', 'select', 'stored_bytes', false),
  ('media_uploads', 'select', 'stored_bytes', false),
  ('media_derivatives', 'select', 'stored_bytes', false),
  ('channels', 'select', 'instance_admin', false),
  ('status_causes', 'select', 'causes_claim', false),
  ('status_causes', 'select', 'causes_store', false),
  ('status_causes', 'select', 'causes_read', false),
  ('status_causes', 'update', 'causes_claim', true),
  ('status_causes', 'update', 'causes_store', true),
  ('post_variants', 'select', 'failing_networks', false),
  ('channels', 'select', 'failing_networks', false),
  ('channel_credentials', 'select', 'refresh_config_networks', false),
  ('channels', 'select', 'refresh_config_networks', false),
  ('operations', 'select', 'failing_networks', false),
  ('channels', 'select', 'platform_figures', false),
  ('media_assets', 'select', 'platform_figures', false),
  ('operations', 'select', 'platform_figures', false),
  ('organization_members', 'select', 'platform_figures', false),
  ('organizations', 'select', 'platform_figures', false),
  ('post_variants', 'select', 'platform_figures', false),
  ('posts', 'select', 'platform_figures', false),
  ('removed_totals', 'select', 'platform_figures', false),
  ('workspace_members', 'select', 'platform_figures', false),
  ('workspaces', 'select', 'platform_figures', false),
  -- A purge keeps the totals of what it removes.
  ('removed_totals', 'select', 'purge_rows', false),
  ('removed_totals', 'insert', 'purge_rows', false),
  ('removed_totals', 'update', 'purge_rows', true)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

CALL app.rebuild_definer_policies('admin_links');
CALL app.rebuild_definer_policies('agent_policies');
CALL app.rebuild_definer_policies('agent_budget_counters');
CALL app.rebuild_definer_policies('agent_post_units');
CALL app.rebuild_definer_policies('agent_people');
CALL app.rebuild_definer_policies('api_keys');
CALL app.rebuild_definer_policies('api_key_workspaces');
CALL app.rebuild_definer_policies('api_request_log');
CALL app.rebuild_definer_policies('api_request_log_instance');
CALL app.rebuild_definer_policies('approval_decisions');
CALL app.rebuild_definer_policies('approval_grants');
CALL app.rebuild_definer_policies('approval_policies');
CALL app.rebuild_definer_policies('approval_policy_steps');
CALL app.rebuild_definer_policies('approval_requests');
CALL app.rebuild_definer_policies('approval_step_approvers');
CALL app.rebuild_definer_policies('approval_step_portal_contacts');
CALL app.rebuild_definer_policies('audit_access_actions');
CALL app.rebuild_definer_policies('audit_exports');
CALL app.rebuild_definer_policies('audit_heads');
CALL app.rebuild_definer_policies('audit_logs');
CALL app.rebuild_definer_policies('bot_claims');
CALL app.rebuild_definer_policies('campaigns');
CALL app.rebuild_definer_policies('channel_capability_snapshots');
CALL app.rebuild_definer_policies('channel_credentials');
CALL app.rebuild_definer_policies('channels');
CALL app.rebuild_definer_policies('client_review_items');
CALL app.rebuild_definer_policies('connect_challenges');
CALL app.rebuild_definer_policies('content_comments');
CALL app.rebuild_definer_policies('data_export_jobs');
CALL app.rebuild_definer_policies('digest_runs');
CALL app.rebuild_definer_policies('email_outbox');
CALL app.rebuild_definer_policies('email_suppressions');
CALL app.rebuild_definer_policies('erasure_ledger');
CALL app.rebuild_definer_policies('erasure_requests');
CALL app.rebuild_definer_policies('evergreen_items');
CALL app.rebuild_definer_policies('evergreen_pools');
CALL app.rebuild_definer_policies('feature_flag_overrides');
CALL app.rebuild_definer_policies('feature_flags');
CALL app.rebuild_definer_policies('hashtag_groups');
CALL app.rebuild_definer_policies('idea_posts');
CALL app.rebuild_definer_policies('ideas');
CALL app.rebuild_definer_policies('idempotency_keys');
CALL app.rebuild_definer_policies('import_jobs');
CALL app.rebuild_definer_policies('import_media');
CALL app.rebuild_definer_policies('import_rows');
CALL app.rebuild_definer_policies('instance_admins');
CALL app.rebuild_definer_policies('instance_settings');
CALL app.rebuild_definer_policies('invitations');
CALL app.rebuild_definer_policies('labels');
CALL app.rebuild_definer_policies('ledger_transitions');
CALL app.rebuild_definer_policies('link_shortener_configs');
CALL app.rebuild_definer_policies('media_assets');
CALL app.rebuild_definer_policies('media_derivatives');
CALL app.rebuild_definer_policies('media_uploads');
CALL app.rebuild_definer_policies('media_upload_links');
CALL app.rebuild_definer_policies('mention_cache');
CALL app.rebuild_definer_policies('notification_deliveries');
CALL app.rebuild_definer_policies('notification_kind_groups');
CALL app.rebuild_definer_policies('notification_preferences');
CALL app.rebuild_definer_policies('notification_targets');
CALL app.rebuild_definer_policies('notifications');
CALL app.rebuild_definer_policies('oauth_flows');
CALL app.rebuild_definer_policies('oauth_workspace_grants');
CALL app.rebuild_definer_policies('operation_attempts');
CALL app.rebuild_definer_policies('operation_evidence');
CALL app.rebuild_definer_policies('operation_media');
CALL app.rebuild_definer_policies('operation_resolutions');
CALL app.rebuild_definer_policies('operations');
CALL app.rebuild_definer_policies('organization_branding');
CALL app.rebuild_definer_policies('organization_invitations');
CALL app.rebuild_definer_policies('organization_key_salts');
CALL app.rebuild_definer_policies('organization_members');
CALL app.rebuild_definer_policies('organization_sso_domains');
CALL app.rebuild_definer_policies('organizations');
CALL app.rebuild_definer_policies('outbox');
CALL app.rebuild_definer_policies('permission_codes');
CALL app.rebuild_definer_policies('portal_contact_identities');
CALL app.rebuild_definer_policies('portal_contacts');
CALL app.rebuild_definer_policies('portal_decision_ips');
CALL app.rebuild_definer_policies('portal_grants');
CALL app.rebuild_definer_policies('post_labels');
CALL app.rebuild_definer_policies('post_media');
CALL app.rebuild_definer_policies('post_variants');
CALL app.rebuild_definer_policies('post_versions');
CALL app.rebuild_definer_policies('post_undo');
CALL app.rebuild_definer_policies('posts');
CALL app.rebuild_definer_policies('provider_apps');
CALL app.rebuild_definer_policies('provider_instance_apps');
CALL app.rebuild_definer_policies('provider_quota_ledger');
CALL app.rebuild_definer_policies('queue_channels');
CALL app.rebuild_definer_policies('queue_slot_claims');
CALL app.rebuild_definer_policies('queue_slots');
CALL app.rebuild_definer_policies('queues');
CALL app.rebuild_definer_policies('rate_buckets');
CALL app.rebuild_definer_policies('recurrence_rules');
CALL app.rebuild_definer_policies('restore_state');
CALL app.rebuild_definer_policies('retention_classes');
CALL app.rebuild_definer_policies('roles');
CALL app.rebuild_definer_policies('rss_feed_channels');
CALL app.rebuild_definer_policies('rss_feeds');
CALL app.rebuild_definer_policies('rss_items');
CALL app.rebuild_definer_policies('session_step_ups');
CALL app.rebuild_definer_policies('status_causes');
CALL app.rebuild_definer_policies('removed_totals');
CALL app.rebuild_definer_policies('share_link_connect');
CALL app.rebuild_definer_policies('share_link_devices');
CALL app.rebuild_definer_policies('share_link_items');
CALL app.rebuild_definer_policies('share_links');
CALL app.rebuild_definer_policies('short_links');
CALL app.rebuild_definer_policies('snippets');
CALL app.rebuild_definer_policies('sso_group_mappings');
CALL app.rebuild_definer_policies('sso_identity');
CALL app.rebuild_definer_policies('sso_providers');
CALL app.rebuild_definer_policies('sso_session_tokens');
CALL app.rebuild_definer_policies('sync_cursors');
CALL app.rebuild_definer_policies('templates');
CALL app.rebuild_definer_policies('tenant_data_catalog');
CALL app.rebuild_definer_policies('usage_reservations');
CALL app.rebuild_definer_policies('user_profiles');
CALL app.rebuild_definer_policies('utm_presets');
CALL app.rebuild_definer_policies('worker_heartbeats');
CALL app.rebuild_definer_policies('copy_minutes');
CALL app.rebuild_definer_policies('workspace_branding');
CALL app.rebuild_definer_policies('workspace_key_salts');
CALL app.rebuild_definer_policies('workspace_members');
CALL app.rebuild_definer_policies('workspace_notes');
CALL app.rebuild_definer_policies('workspaces');
CALL app.rebuild_definer_policies('zone_rule_state');

-- Creating a leaf needs the parent's owner, so the first partitions of every partitioned table are made as that role,
-- exactly as the daily job makes the later ones.
SET ROLE shoutory_definer;
SELECT app.ensure_partitions();
RESET ROLE;
