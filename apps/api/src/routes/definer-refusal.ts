import type { ErrorCode } from "@shoutory/core/errors";
import type { TenantTx } from "@shoutory/db/context";
import { Refusal, type RefusalDetails } from "../errors/refusal.js";

// Their RAISE messages start with `<name> ` or `<name>:`.
const DEFINERS = [
  "resolve_workspace_access",
  "my_workspaces",
  "my_organizations",
  "organization_create",
  "workspace_create",
  "workspace_archive",
  "workspace_unarchive",
  "workspace_avatar_set",
  // The trigger that keeps an archived workspace read-only.
  "workspace_guard",
  "invitation_create",
  "invitation_revoke",
  "invitation_accept",
  "member_role_set",
  "member_remove",
  "member_needs_approval_set",
  // The guard on the roles table and the role definers.
  "roles",
  "role_create",
  "role_update",
  "role_archive",
  "organization_salt_ensure",
  "organization_branding_save",
  "workspace_branding_save",
  "organization_sender_open",
  "organization_sender_mark",
  "sso_provider_save",
  "sso_domain_add",
  "sso_domain_mark_verified",
  "sso_domain_open",
  "sso_enforcement_set",
  "sso_break_glass_set",
  "sso_mapping_set",
  "sso_session_hours_set",
  "sso_config",
  "organization_invitation_create",
  "organization_invitation_revoke",
  "organization_invitation_accept",
  "organization_member_remove",
  "organization_member_list",
  "organization_invitation_list",
  "channel_disable",
  "channel_enable",
  "channel_rename",
  "channel_defaults_set",
  "channel_disconnect",
  "credential_destroy",
  "notification",
  "notification_preference",
  "notification_target",
  "webhook_endpoint",
  "notification_delivery",
  "channel_connect",
  "channel_check_begin",
  "confirm_linked_channel",
  "connect_link",
  "oauth_flow_put",
  "connect_challenge_put",
  "connect_challenge_renew",
  "connect_challenge_status",
  "feature_flag_override_set",
  "instance_setting_set",
  "instance_notice_set",
  "copy_dismiss",
  "instance_settings_read",
  "social_provider_set",
  "social_secret_generation",
  "resolve_operation",
  "resume_target_parts",
  "ledger_settled_guard",
  "operation_cancel",
  // The post definers, and the principal check they share with the media definers (`media: refused`).
  "post",
  "queue",
  "recurrence",
  "label",
  "campaign",
  "import",
  "rss",
  "evergreen",
  "approval_policy",
  "agent_policy",
  "approval",
  "audit_retention_set",
  "audit_export_request",
  "audit_retention_floor_set",
  "audit_retention_floor_get",
  "audit_org_log",
  "portal",
  "portal_handed_links_set",
  "share",
  "comment",
  "snippet",
  "hashtag_group",
  "template",
  "idea",
  "mention_cache",
  "link_shortener",
  "utm_preset",
  "media",
  "media_register",
  "media_mark_uploaded",
  "media_set_multipart",
  "media_delete",
  "media_set_metadata",
  "request_workspace_export",
  "request_user_export",
  "user_export_read",
  "request_erasure",
  "request_workspace_deletion",
  "restore_workspace",
  "request_organization_deletion",
  "organization_deletion_state",
  "restore_organization",
  "instance_user_list",
  "instance_user_suspend",
  "password_link_create",
  "instance_workspace_list",
  "instance_workspace_restore",
  "create_api_key",
  "revoke_api_key",
  "reassign_api_key",
  "api_key_list",
  "idempotency",
  "grant_workspace_consent",
  "revoke_oauth_grant",
  "revoke_oauth_client_grants",
  "oauth_client_display",
  "connected_apps_list",
  "request_log_list",
  "post_activity",
  "oauth_grant_used",
  "media_upload_link_read",
  "oauth_grant_scopes_set",
  "oauth_app",
  "workspace_notes_save",
  "restore_confirm",
  "restore_went_out",
];
const isDefinerMessage = (message: unknown): message is string =>
  typeof message === "string" &&
  DEFINERS.some((name) => message.startsWith(`${name} `) || message.startsWith(`${name}:`));

// The definers' own refusals, answered after the transaction has rolled back. Any other state, and the same state
// under another message (a revoked grant or a row-security refusal is also 42501), propagates as a defect.
const DEFINER_STATES: Readonly<Record<string, ErrorCode>> = {
  "42501": "not_found",
  "22023": "validation_failed",
  "54000": "limit_reached",
  "53400": "limit_reached",
  SH403: "forbidden",
  SH409: "conflict",
  SH410: "invitation_unusable",
  SH422: "unprocessable_content",
  SH429: "too_many_requests",
};

// The reason codes a definer puts after its name (`invitation_accept: expired`); any other text is never sent on.
const REASONS: ReadonlySet<string> = new Set([
  "out_of_bounds",
  "in_progress",
  "too_many_rows",
  "below_floor",
  "too_many_workspaces",
  "decide_needs_approver",
  "delete_needs_admin",
  "raise_needs_holder",
  "email_mismatch",
  "email_unverified",
  "already_member",
  "pending_duplicate",
  "already_ended",
  "not_waiting",
  "already_being_sent",
  "already_on_hold",
  "held_by_client",
  "held_by_restore",
  "held_has_changes",
  "pick_new_time",
  "last_owner",
  "in_flight",
  "already_owner",
  "used",
  "revoked",
  "expired",
  "channel_not_connected",
  "media_unavailable",
  "media_preparing",
  "post_in_flight",
  "post_unknown_state",
  "post_not_scheduled",
  "use_edit",
  "variant_has_history",
  "post_archived",
  "recurrence_template",
  "not_partial",
  "part_unresolved",
  "operation_in_flight",
  "resume_cap_reached",
  "post_removed",
  "not_published",
  "targets_missing",
  "edit_window_closed",
  "delete_window_closed",
  "capability_missing",
  "storage_full",
  "too_large",
  "in_use",
  "not_deletable",
  "not_ready",
  "workspace_archived",
  "deletion_requested",
  "idempotency_key_reused",
  "in_the_past",
  "version_changed",
  "has_operations",
  "no_free_slot",
  "channel_not_in_queue",
  "queue_slot_shared",
  "has_pool",
  "busy",
  "recurrence_exists",
  "template_has_no_variant",
  "template_needs_file",
  "label_exists",
  "campaign_exists",
  "campaign_archived",
  "duplicate_file",
  "wrong_state",
  "already_waiting",
  "open_job_cap",
  "version_conflict",
  "mode_conflict",
  "unknown_media",
  "media_urls_locked",
  "stale",
  "feed_cap",
  "duplicate_address",
  "already_in_pool",
  "pool_exists",
  "policy_exists",
  "step_cap",
  "approver_cap",
  "is_copy",
  "pool_cap",
  "item_cap",
  "snippet_exists",
  "hashtag_group_exists",
  "template_exists",
  "utm_preset_exists",
  "request_already_open",
  "no_eligible_approver",
  "no_approval_policy",
  "approval_whole_post",
  "not_asked",
  "approval_reset_needs_confirm",
  "request_not_open",
  "already_decided",
  "self_approval_forbidden",
  "not_in_step",
  "role_lost",
  "not_decider",
  "undo_window_closed",
  "request_replaced",
  "grant_consumed",
  "grant_required",
  "grant_stale",
  "not_requester",
  "not_author",
  "not_open_suggestion",
  "anchor_moved",
  "contact_exists",
  "token_reused",
  "handed_links_off",
  "name_taken",
  "workspace_owner",
  "issuer_locked",
  "exists",
  "not_verified",
  "no_break_glass",
  "no_provider",
  "break_glass_limit",
  "secret_generation",
  "not_in_grace",
  "organization_in_deletion",
  "sole_owner",
  "last_admin",
  "self",
  "admin",
  "suspended",
  "sso",
  "one_decider",
  "stale_version",
  "already_published",
  "slot_taken",
  "slot_passed",
  "not_a_slot",
  "post_published",
  "nothing_to_undo",
  "undo_expired",
]);

// The 53400 caps that say which one was hit; the queue and rule caps keep no reason.
const CAP_REASONS: ReadonlySet<string> = new Set([
  "label_cap",
  "campaign_cap",
  "post_label_cap",
  "snippet_cap",
  "hashtag_group_cap",
  "template_cap",
  "idea_cap",
  "preset_cap",
  "endpoint_cap",
  "contact_cap",
  "comment_cap",
  "role_cap",
  "workspace_cap",
  "oauth_app_cap",
]);

// A definer that explains its refusal in a sentence instead of a code; the sentence becomes the code a client reads.
const SENTENCES: Readonly<Record<string, string>> = {
  "the channel is not connected, reconnect it first": "channel_not_connected",
  "the part is already published": "already_published",
};

// `invitation_accept` puts "expires <timestamptz>; invited by <name>" in DETAIL. Only the timestamp is read, by
// this strict pattern; the name is never read, and a DETAIL that does not match gives the reason alone.
const EXPIRY =
  /^expires (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d{1,6})?([+-]\d{2})(?::(\d{2}))?; invited by /s;

function expiryOf(detail: unknown): string | undefined {
  const found = typeof detail === "string" ? EXPIRY.exec(detail) : null;
  if (!found) return undefined;
  const [, day, time, hours, minutes] = found;
  const at = new Date(`${day}T${time}${hours}:${minutes ?? "00"}`);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

// `workspace_notes_save` puts "current_version N" in DETAIL so a stale writer learns the version to reload.
function currentVersionOf(detail: unknown): number | undefined {
  const found = typeof detail === "string" ? /^current_version (\d{1,9})$/.exec(detail) : null;
  return found ? Number(found[1]) : undefined;
}

// What a person may do next after a post write is refused, by the reason: the copy to a draft is always one.
const NEXT_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  post_in_flight: ["duplicate"],
  post_unknown_state: ["duplicate"],
  post_not_scheduled: ["duplicate"],
  use_edit: ["edit", "duplicate"],
  variant_has_history: ["duplicate"],
  post_archived: ["duplicate"],
};

// `grant_workspace_consent` puts the workspaces that bar deleting in DETAIL, so the page can name them.
function barredWorkspacesOf(message: string, detail: unknown): RefusalDetails | undefined {
  if (message !== "grant_workspace_consent: delete_needs_admin" || typeof detail !== "string")
    return undefined;
  return { workspaces: detail.split(",") };
}

// One confirmation lifts a restore's hold and a client's, so a caller is told of both.
const clientHeldOf = (reason: string, detail: unknown) =>
  reason === "held_by_restore" && detail === "held_by_client" ? { client_held: true } : {};

function detailsOf(state: string, message: string, detail: unknown): RefusalDetails | undefined {
  const said = message.split(": ")[1];
  // The erasure refusal names what the person owns after its code, so the code is the first word.
  const reason =
    said === undefined
      ? undefined
      : said.startsWith("sole_owner ")
        ? "sole_owner"
        : (SENTENCES[said] ?? said);
  if (reason === undefined) return undefined;
  const known = state.startsWith("SH") ? REASONS.has(reason) : state === "53400" && CAP_REASONS.has(reason);
  if (!known) return undefined;
  const expires = state === "SH410" && reason === "expired" ? expiryOf(detail) : undefined;
  const actions = Object.hasOwn(NEXT_ACTIONS, reason) ? NEXT_ACTIONS[reason] : undefined;
  const current = message.startsWith("workspace_notes_save:") ? currentVersionOf(detail) : undefined;
  return {
    reason,
    ...clientHeldOf(reason, detail),
    ...(current === undefined ? {} : { current_version: current }),
    ...(expires === undefined ? {} : { expires_at: expires }),
    ...(actions === undefined ? {} : { actions }),
  };
}

// Only the invitation, member, channel, resolution, creation and archive definers raise the SH states, and the post writes for
// their named reasons; the same state under another definer's name is a defect.
const SH_DEFINERS =
  /^(reassign_api_key|create_api_key):|^idempotency: in_flight$|^(request_(workspace_export|erasure|workspace_deletion|organization_deletion)|restore_(workspace|organization)|instance_(user_suspend|workspace_restore)):|^(invitation|member|channel)_|^(sso_(provider_save|domain_add|domain_mark_verified|domain_open|enforcement_set|break_glass_set|mapping_set|session_hours_set)|organization_salt_ensure):|^confirm_linked_channel:|^connect_link:|^connect_challenge_(put|renew):|^(resolve_operation|operation_cancel):|^resume_target_parts: (not_partial|part_unresolved|operation_in_flight|resume_cap_reached|channel_not_connected|post_archived|post_removed|held_by_restore)$|^(workspace|organization)_create:|^(password_link_create|copy_dismiss):|^workspace_(archive|unarchive|avatar_set|guard):|^role_(create|update|archive):|^organization_(invitation_(create|revoke|accept)|member_remove):|^media_(register|mark_uploaded|set_multipart|delete|set_metadata):|^approval: (request_already_open|no_eligible_approver|request_not_open|already_decided|self_approval_forbidden|not_in_step|role_lost|not_decider|undo_window_closed|request_replaced|grant_consumed|grant_required|grant_stale|not_requester|no_approval_policy|not_asked|one_decider|stale_version)$|^notification_target: (version_changed|wrong_state)$|^ledger_settled_guard: the part is already published$|^workspace_branding_save: workspace_archived$|^comment: (not_author|not_open_suggestion|anchor_moved)$|^portal: (contact_exists|token_reused|handed_links_off)$|^portal_handed_links_set: (rank too low|workspace_archived)$|^share: token_reused$|^post: (approval_reset_needs_confirm|media_unavailable|post_in_flight|post_unknown_state|post_not_scheduled|use_edit|variant_has_history|post_archived|recurrence_template|channel_not_connected|not_published|targets_missing|edit_window_closed|delete_window_closed|capability_missing|in_the_past|version_changed|has_operations|approval_whole_post|already_being_sent|already_on_hold|not_waiting|held_by_client|held_by_restore|held_has_changes|pick_new_time|publish_resolve_needed|post_published|nothing_to_undo|undo_expired)$|^workspace_notes_save: version_changed$|^queue: (version_changed|no_free_slot|channel_not_in_queue|queue_slot_shared|has_pool|busy|slot_taken|slot_passed|not_a_slot)$|^recurrence: (version_changed|recurrence_exists|template_has_no_variant|template_needs_file|busy)$|^label: (version_changed|label_exists)$|^campaign: (version_changed|campaign_exists|campaign_archived)$|^import: (duplicate_file|wrong_state|open_job_cap|version_conflict|mode_conflict|unknown_media|media_urls_locked)$|^rss: (stale|feed_cap|duplicate_address|channel_not_in_queue)$|^evergreen: (version_changed|not_published|already_in_pool|pool_exists|channel_not_in_queue|is_copy|pool_cap|item_cap)$|^approval_policy: (version_changed|policy_exists|rank too low|workspace_archived|step_cap|approver_cap)$|^(snippet|template|idea): version_changed$|^(snippet|hashtag_group|template): \w+_exists$|^hashtag_group: version_changed$|^mention_cache: channel_not_connected$|^link_shortener: version_changed$|^utm_preset: utm_preset_exists$|^audit_retention_set: (below_floor|rank too low|workspace_archived)$|^audit_export_request: (in_progress|rank too low|workspace_archived)$|^((organization|workspace)_branding_save|organization_sender_(open|mark)): rank too low$|^webhook_endpoint: (version_changed|wrong_state|already_waiting)$|^agent_policy: version_changed$|^grant_workspace_consent: delete_needs_admin$|^oauth_grant_scopes_set: (version_changed|raise_needs_holder|workspace_archived|decide_needs_approver|delete_needs_admin)$/;
const LIMIT_DEFINERS =
  /^(workspace|organization)_create:|^(import: open_job_cap|rss: feed_cap|evergreen: (pool_cap|item_cap)|approval_policy: (step_cap|approver_cap))$/;

// A creation definer's SH429 puts "retry after N seconds" in DETAIL; anything else gives the default Retry-After.
const RETRY_AFTER = /^retry after (\d{1,9}) seconds$/;
const retryAfterOf = (state: string, detail: unknown): number | undefined => {
  const found = state === "SH429" && typeof detail === "string" ? RETRY_AFTER.exec(detail) : null;
  return found ? Number(found[1]) : undefined;
};

// The agent gate answers with the reason alone, so a client reads which policy rule refused the write.
const GATE_REASONS: ReadonlySet<unknown> = new Set(["agent_policy_required", "agent_kind_not_allowed"]);

export function definerRefusal(error: unknown): Refusal | undefined {
  const { code: state, message, detail } = error as { code?: unknown; message?: unknown; detail?: unknown };
  if (state === "SH403" && GATE_REASONS.has(message)) {
    return new Refusal("forbidden", `definer refused: ${state}`, {
      cause: error,
      details: { reason: message as string },
    });
  }
  const code = typeof state === "string" && isDefinerMessage(message) ? DEFINER_STATES[state] : undefined;
  if (!code || typeof state !== "string" || typeof message !== "string") return undefined;
  if (state.startsWith("SH") && !SH_DEFINERS.test(message)) return undefined;
  if (state === "SH429" && !LIMIT_DEFINERS.test(message)) return undefined;
  const details = barredWorkspacesOf(message, detail) ?? detailsOf(state, message, detail);
  const retryAfterSeconds = retryAfterOf(state, detail);
  return new Refusal(code, `definer refused: ${state}`, {
    cause: error,
    ...(details ? { details } : {}),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  });
}

// A write's own database refusals, answered after the transaction has rolled back: a check the document check missed
// (it carries the failing row, which a 500 would log), a duplicate and a channel or medium removed meanwhile.
function databaseRefusal(error: unknown): Refusal | undefined {
  const { code, table, message } = error as { code?: unknown; table?: unknown; message?: unknown };
  const ours =
    (typeof table === "string" && table.startsWith("post_")) ||
    (typeof message === "string" && message.startsWith("post:"));
  if (!ours) return undefined;
  const refuse = (kind: "unprocessable_content" | "conflict", reason: string) =>
    new Refusal(kind, `post write refused: ${reason}`, { cause: error, details: { reason } });
  if (code === "23514") return refuse("unprocessable_content", "content_bound");
  if (code === "23505") return refuse("conflict", "duplicate_variant");
  return code === "23503" ? refuse("conflict", "reference_removed") : undefined;
}

// The one way a route calls a definer: its refusals, and the database refusals a post write can meet, answer as they do
// for every post write.
export async function callDefinerRows<Row extends Record<string, unknown>>(
  tx: TenantTx,
  sql: string,
  params: unknown[],
): Promise<Row[]> {
  try {
    return (await tx.query(sql, params)).rows as Row[];
  } catch (error) {
    throw definerRefusal(error) ?? databaseRefusal(error) ?? error;
  }
}

export async function callDefiner<Row extends Record<string, unknown> = Record<string, string>>(
  tx: TenantTx,
  sql: string,
  params: unknown[],
): Promise<Row> {
  return (await callDefinerRows<Row>(tx, sql, params))[0] ?? ({} as Row);
}

// The first statement of a member's transaction that makes a lasting way in: the person is held, and the session that
// asks has to still stand, so a request that was under way when the account was taken over makes nothing.
export async function holdSession(tx: TenantTx, sessionId: string): Promise<void> {
  const { held } = await callDefiner<{ held: boolean }>(tx, "SELECT app.session_hold($1) AS held", [
    sessionId,
  ]);
  if (!held) throw new Refusal("unauthenticated", "the session has ended");
}
