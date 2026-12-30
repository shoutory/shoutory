import type { AuditAction } from "./actions.js";

// The metadata keys of each action a reader may see, one entry for every action: an action that writes no metadata lists
// none, and a new action does not compile until it says so. A key joins its action's list only when someone has checked
// what the key can hold, so no token, address or free text leaves by accident; a key a writer adds and the list lacks
// fails the audit-metadata contract.
const NONE: readonly string[] = [];
const POST = ["post_id"] as const;
const AUTH = ["method", "provider"] as const;
const CHANNEL = ["provider_id"] as const;
const CHANNEL_WAS = ["provider_id", "was"] as const;
const SCHEDULED = ["variants", "outcome"] as const;
const VERSION = ["version"] as const;
const ROLE = ["role"] as const;
const INVITED = ["role", "link_shown"] as const;
// The id of a custom role; its name is free text and is never listed.
const ROLE_ID = ["role_id"] as const;
// When the deletion was asked for.
const SINCE = ["since"] as const;
const FROM_TO = ["from", "to"] as const;
// Which server; never its path or a query.
const HOST = ["host", "port"] as const;
const PORTAL_GRANT = ["portal_contact_id", "scope", "expires_at"] as const;
export const AUDIT_METADATA_KEYS: Readonly<Record<AuditAction, readonly string[]>> = {
  "agent_policy.saved": ["mode", "daily_post_cap", "allowed_kinds"],
  "ai_host.added": HOST,
  "ai_host.removed": HOST,
  "ai_key.created": ["provider"],
  "ai_key.granted": ["workspace_id"],
  "ai_key.revoked": ["provider"],
  "ai_key.rotated": ["provider"],
  "ai_key.ungranted": ["workspace_id"],
  "ai_settings.saved": ["provider", "model", "daily_credit_cap"],
  "ai_settings.switched": ["enabled"],
  // The address itself carries a query that may hold a token, so only the list of events and what changed are shown.
  "webhook_endpoint.created": ["event_types"],
  "webhook_endpoint.changed": ["event_types", "url_changed", "version"],
  "webhook_endpoint.disabled": ["reason"],
  "webhook_endpoint.reenabled": NONE,
  "webhook_endpoint.secret_rotated": NONE,
  "webhook_endpoint.tested": ["outcome_class", "status"],
  "webhook_delivery.redelivered": ["delivery_id", "event_type"],
  // The name of a key is free text and is never listed.
  "api_key.created": ["scopes", "expires_at"],
  "api_key.reassigned": FROM_TO,
  "api_key.revoked": NONE,
  // `kind` is one of the three registration kinds and `reason` one of two fixed error names: neither holds free text.
  "oauth.client_refused": ["kind", "reason"],
  "oauth.client_deleted": NONE,
  "oauth.client_registered": ["kind"],
  "oauth.client_updated": NONE,
  "oauth.grant_created": ["client_id", "scopes"],
  "oauth.grant_revoked": ["client_id"],
  "oauth.grant_scopes_changed": ["client_id", "from", "to"],
  "approval.ask_cancelled": NONE,
  "approval.decided": [...POST, "decision", "step_no", "outcome", "portal_grant_id", "handed_by"],
  "approval.policy_deactivated": VERSION,
  "approval.policy_saved": VERSION,
  "approval.requested": POST,
  "approval.undone": [...POST, "step_no", "portal_grant_id"],
  "approval.withdrawn": POST,
  "audit.export_requested": FROM_TO,
  "audit.retention_changed": ["months", "previous"],
  "auth.account_handover": ["method"],
  "auth.admin_link_printed": NONE,
  "auth.admin_link_used": NONE,
  "auth.email_change": NONE,
  "auth.factor_change": NONE,
  "auth.password_change": NONE,
  "auth.password_link_used": NONE,
  "auth.recovery_codes_change": NONE,
  "auth.sign_in": AUTH,
  "auth.social_link": AUTH,
  "auth.social_unlink": AUTH,
  "auth.sso_link": AUTH,
  "auth.step_up": AUTH,
  "branding.organization_saved": NONE,
  "branding.sender_checked": ["verified"],
  "branding.workspace_saved": NONE,
  "campaign.archived": NONE,
  "campaign.created": NONE,
  "campaign.updated": NONE,
  "channel.connect_refused": ["outcome", "provider_id"],
  "channel.confirmed": CHANNEL,
  "channel.defaults_set": ["signature_id", "utm_preset_id"],
  "channel.connected": CHANNEL,
  "channel.disabled": CHANNEL_WAS,
  "channel.disconnected": CHANNEL_WAS,
  "channel.enabled": CHANNEL,
  "channel.reconnect_needed": ["reason"],
  "channel.renamed": NONE,
  "comment.visibility_changed": [...POST, "comment_id", ...FROM_TO],
  "comment.deleted": [...POST, "comment_id"],
  "erasure.applied": NONE,
  "erasure.requested": NONE,
  "evergreen.item_added": NONE,
  "evergreen.item_removed": NONE,
  "evergreen.pool_created": NONE,
  "evergreen.pool_deleted": NONE,
  "evergreen.pool_updated": NONE,
  "export.requested": NONE,
  "feed.created": NONE,
  "feed.deleted": NONE,
  "feed.paused": NONE,
  "feed.resumed": NONE,
  "feed.updated": NONE,
  "flag.override_set": ["on"],
  "hashtag.group_created": NONE,
  "hashtag.group_deleted": NONE,
  "hashtag.group_updated": NONE,
  "idea.converted": POST,
  "idea.created": NONE,
  "idea.deleted": NONE,
  "idea.updated": NONE,
  "import.cancelled": NONE,
  "import.committed": ["imported", "failed"],
  "import.staged": ["rows"],
  "import.validated": ["total", "valid", "invalid"],
  "instance.app_replaced": CHANNEL,
  "instance.app_stored": NONE,
  "instance.copy_dismissed": NONE,
  "instance.notice_cleared": NONE,
  "instance.notice_set": NONE,
  "instance.setting_set": NONE,
  "instance.social_provider_set": ["key", "configured"],
  "invitation.accepted": ROLE,
  "invitation.created": INVITED,
  "invitation.revoked": NONE,
  "label.created": NONE,
  "label.deleted": NONE,
  "label.updated": NONE,
  "member.left": ROLE,
  "member.approval_requirement_changed": FROM_TO,
  "member.removed": ROLE,
  "member.role_changed": FROM_TO,
  "notification.target_created": ["kind"],
  "notification.target_deleted": ["kind"],
  "notification.target_rotated": ["kind"],
  "operation.cancelled": ["kind", "variant_id"],
  "operation.resolved": ["kind", "variant_id", "new_operation_id"],
  "organization.created": NONE,
  "organization.deletion_requested": SINCE,
  "organization.deletion_restored": NONE,
  "organization.invitation_accepted": ROLE,
  "organization.invitation_created": INVITED,
  "organization.invitation_revoked": NONE,
  "organization.member_removed": ROLE,
  "organization.owner_set": NONE,
  "organization.purged": NONE,
  "portal.comment_created": [...POST, "version_id", "portal_grant_id"],
  "portal.contact_added": ["locale"],
  "portal.contact_disabled": [],
  "portal.contact_enabled": [],
  "portal.grant_issued": [...PORTAL_GRANT, "handed"],
  "portal.grant_revoked": ["portal_contact_id", "scope"],
  "portal.handed_links_off": ["ended"],
  "portal.handed_links_on": NONE,
  "portal.link_locked": NONE,
  "portal.link_opened": NONE,
  "portal.new_link_requested": ["previous_grant_id"],
  "post.campaign_set": NONE,
  "post.delete_requested": NONE,
  "post.discarded": ["post_id", "version_id"],
  "post.edit_requested": NONE,
  "post.held": ["version_id", "variant_ids", "portal_grant_id"],
  "post.labels_set": NONE,
  "post.publish_now": SCHEDULED,
  "post.queued": ["queue_id", "slot_at", "variants"],
  "post.released": ["variants"],
  "post.rescheduled": ["variant_id", "queue_id", "outcome"],
  "post.resumed": ["channel", "variant_id", "part"],
  "post.scheduled": SCHEDULED,
  "post.undiscarded": ["post_id", "outcome"],
  "post.unscheduled": ["variants"],
  "post.went_out": ["variant_id"],
  "queue.created": NONE,
  "queue.deleted": ["unlinked"],
  "queue.paused": NONE,
  "queue.resumed": NONE,
  "queue.updated": NONE,
  "recurrence.created": NONE,
  "recurrence.deleted": ["removed", "kept"],
  "recurrence.paused": ["removed"],
  "recurrence.resumed": NONE,
  "recurrence.updated": ["replaced"],
  "restore.confirmed": NONE,
  "restore.held": ["variants", "operations"],
  "role.archived": ROLE_ID,
  "role.created": ROLE_ID,
  // The permissions a change took away, as codes of the closed list.
  "role.updated": [...ROLE_ID, "removed"],
  "share.commented": NONE,
  "share.created": ["kind", "expires_at"],
  "share.link_locked": NONE,
  "share.opened": NONE,
  "share.revoked": ["kind"],
  "shortener.deleted": NONE,
  "shortener.saved": NONE,
  "snippet.created": NONE,
  "snippet.deleted": NONE,
  "snippet.updated": NONE,
  "sso.break_glass_set": ["on"],
  "sso.break_glass_used": NONE,
  "sso.domain_added": NONE,
  "sso.domain_lapsed": NONE,
  "sso.domain_verified": NONE,
  "sso.enforcement_changed": ["enforced"],
  "sso.mapping_changed": NONE,
  "sso.provider_saved": NONE,
  "sso.session_lifetime_changed": ["hours"],
  "template.applied": POST,
  "template.created": NONE,
  "template.deleted": NONE,
  "template.updated": NONE,
  "user.password_link_created": NONE,
  "user.reinstated": NONE,
  "user.suspended": NONE,
  "utm.preset_deleted": NONE,
  "utm.preset_saved": NONE,
  "workspace.archived": NONE,
  "workspace.created": NONE,
  "workspace.deletion_requested": SINCE,
  "workspace.deletion_restored": NONE,
  "workspace.brand_kit_saved": NONE,
  "workspace.notes_saved": NONE,
  "workspace.owner_set": NONE,
  "workspace.owner_transferred": FROM_TO,
  "workspace.purged": NONE,
  "workspace.restored": NONE,
  "workspace.updated": NONE,
};

export interface AuditRowFacts {
  readonly id: string;
  readonly at: Date | string;
  readonly actor_kind: string;
  readonly actor_ref: string;
  readonly action: string;
  readonly resource_kind: string;
  readonly resource_id: string;
  readonly request_id: string | null;
  readonly metadata: Record<string, unknown>;
}

function allowedMetadata(action: string, metadata: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.hasOwn(AUDIT_METADATA_KEYS, action)
    ? AUDIT_METADATA_KEYS[action as AuditAction]
    : undefined;
  if (keys === undefined || keys.length === 0) return {};
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => keys.includes(key)));
}

/** The one view of an audit row that the list and the export share: no digest, hash or unlisted metadata key. */
export function projectAuditRow(row: AuditRowFacts): Omit<AuditRowFacts, "metadata"> & {
  readonly metadata: Record<string, unknown>;
} {
  return {
    id: row.id,
    at: row.at,
    actor_kind: row.actor_kind,
    actor_ref: row.actor_ref,
    action: row.action,
    resource_kind: row.resource_kind,
    resource_id: row.resource_id,
    request_id: row.request_id,
    metadata: allowedMetadata(row.action, row.metadata),
  };
}
