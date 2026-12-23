import { describe, expect, it } from "vitest";
import { definerRefusal } from "./definer-refusal.js";

const raised = (code: string, message: string, detail?: string) =>
  Object.assign(new Error(message), { code, detail });
const DETAIL = "expires 2026-11-20 10:00:00.123456+00; invited by Someone Else";
const EXPIRES = "2026-11-20T10:00:00.000Z";
const ACCEPT = "invitation_accept";
const UNUSABLE = "invitation_unusable";

const MAPPED: [string, string, string | undefined, string, Record<string, string | number> | undefined][] = [
  ["SH403", `${ACCEPT}: email_mismatch`, undefined, "forbidden", { reason: "email_mismatch" }],
  ["SH403", "member_role_set: rank too low", undefined, "forbidden", undefined],
  ["SH409", "member_remove: last_owner", undefined, "conflict", { reason: "last_owner" }],
  ["SH409", "idempotency: in_flight", undefined, "conflict", { reason: "in_flight" }],
  ["42501", "invitation_revoke: refused", undefined, "not_found", undefined],
  ["42501", "post: refused", undefined, "not_found", undefined],
  ["42501", "media: refused", undefined, "not_found", undefined],
  ["SH409", "media_set_multipart: the asset is not a pending upload", undefined, "conflict", undefined],
  ["SH422", "post: media_unavailable", undefined, "unprocessable_content", { reason: "media_unavailable" }],
  ["SH409", "queue: queue_slot_shared", undefined, "conflict", { reason: "queue_slot_shared" }],
  ["SH422", "queue: no_free_slot", undefined, "unprocessable_content", { reason: "no_free_slot" }],
  ["SH409", "queue: version_changed", undefined, "conflict", { reason: "version_changed" }],
  ["SH409", "queue: has_pool", undefined, "conflict", { reason: "has_pool" }],
  ["SH409", "queue: busy", undefined, "conflict", { reason: "busy" }],
  ["SH409", "recurrence: busy", undefined, "conflict", { reason: "busy" }],
  ["SH409", "recurrence: version_changed", undefined, "conflict", { reason: "version_changed" }],
  ["SH409", "label: label_exists", undefined, "conflict", { reason: "label_exists" }],
  ["SH409", "campaign: campaign_exists", undefined, "conflict", { reason: "campaign_exists" }],
  ["SH409", "import: duplicate_file", undefined, "conflict", { reason: "duplicate_file" }],
  ["SH409", "import: wrong_state", undefined, "conflict", { reason: "wrong_state" }],
  ["SH429", "import: open_job_cap", undefined, "too_many_requests", { reason: "open_job_cap" }],
  ["42501", "import: refused", undefined, "not_found", undefined],
  ["42501", "rss: refused", undefined, "not_found", undefined],
  ["SH409", "rss: stale", undefined, "conflict", { reason: "stale" }],
  ["SH409", "rss: duplicate_address", undefined, "conflict", { reason: "duplicate_address" }],
  ["SH429", "rss: feed_cap", undefined, "too_many_requests", { reason: "feed_cap" }],
  ["42501", "evergreen: refused", undefined, "not_found", undefined],
  ["SH409", "evergreen: version_changed", undefined, "conflict", { reason: "version_changed" }],
  ["SH409", "evergreen: not_published", undefined, "conflict", { reason: "not_published" }],
  ["SH409", "evergreen: already_in_pool", undefined, "conflict", { reason: "already_in_pool" }],
  ["SH409", "evergreen: pool_exists", undefined, "conflict", { reason: "pool_exists" }],
  [
    "SH422",
    "evergreen: channel_not_in_queue",
    undefined,
    "unprocessable_content",
    { reason: "channel_not_in_queue" },
  ],
  ["SH429", "evergreen: pool_cap", undefined, "too_many_requests", { reason: "pool_cap" }],
  ["SH429", "evergreen: item_cap", undefined, "too_many_requests", { reason: "item_cap" }],
  ["SH422", "evergreen: is_copy", undefined, "unprocessable_content", { reason: "is_copy" }],
  ["42501", "approval_policy: refused", undefined, "not_found", undefined],
  ["42501", "comment: refused", undefined, "not_found", undefined],
  ["SH403", "comment: not_author", undefined, "forbidden", { reason: "not_author" }],
  ["SH409", "comment: not_open_suggestion", undefined, "conflict", { reason: "not_open_suggestion" }],
  ["SH409", "comment: anchor_moved", undefined, "conflict", { reason: "anchor_moved" }],
  ["SH403", "approval_policy: rank too low", undefined, "forbidden", undefined],
  ["SH409", "approval_policy: version_changed", undefined, "conflict", { reason: "version_changed" }],
  ["SH409", "approval_policy: policy_exists", undefined, "conflict", { reason: "policy_exists" }],
  ["SH429", "approval_policy: step_cap", undefined, "too_many_requests", { reason: "step_cap" }],
  ["SH429", "approval_policy: approver_cap", undefined, "too_many_requests", { reason: "approver_cap" }],
  [
    "22023",
    "approval_policy: an approver is not an active member who can approve",
    undefined,
    "validation_failed",
    undefined,
  ],
  ["SH409", "label: version_changed", undefined, "conflict", { reason: "version_changed" }],
  ["SH409", "campaign: version_changed", undefined, "conflict", { reason: "version_changed" }],
  [
    "SH422",
    "campaign: campaign_archived",
    undefined,
    "unprocessable_content",
    { reason: "campaign_archived" },
  ],
  ["53400", "label: label_cap", undefined, "limit_reached", { reason: "label_cap" }],
  ["53400", "campaign: campaign_cap", undefined, "limit_reached", { reason: "campaign_cap" }],
  ["53400", "label: post_label_cap", undefined, "limit_reached", { reason: "post_label_cap" }],
  ["SH409", "snippet: snippet_exists", undefined, "conflict", { reason: "snippet_exists" }],
  ["SH409", "hashtag_group: hashtag_group_exists", undefined, "conflict", { reason: "hashtag_group_exists" }],
  ["SH409", "template: template_exists", undefined, "conflict", { reason: "template_exists" }],
  ["SH409", "snippet: version_changed", undefined, "conflict", { reason: "version_changed" }],
  ["SH409", "link_shortener: version_changed", undefined, "conflict", { reason: "version_changed" }],
  ["SH409", "utm_preset: utm_preset_exists", undefined, "conflict", { reason: "utm_preset_exists" }],
  ["53400", "utm_preset: preset_cap", undefined, "limit_reached", { reason: "preset_cap" }],
  ["53400", "webhook_endpoint: endpoint_cap", undefined, "limit_reached", { reason: "endpoint_cap" }],
  ["SH409", "webhook_endpoint: wrong_state", undefined, "conflict", { reason: "wrong_state" }],
  ["SH409", "idea: version_changed", undefined, "conflict", { reason: "version_changed" }],
  [
    "SH409",
    "mention_cache: channel_not_connected",
    undefined,
    "conflict",
    { reason: "channel_not_connected" },
  ],
  ["53400", "snippet: snippet_cap", undefined, "limit_reached", { reason: "snippet_cap" }],
  ["53400", "hashtag_group: hashtag_group_cap", undefined, "limit_reached", { reason: "hashtag_group_cap" }],
  ["53400", "template: template_cap", undefined, "limit_reached", { reason: "template_cap" }],
  ["53400", "idea: idea_cap", undefined, "limit_reached", { reason: "idea_cap" }],
  ["SH409", "portal: contact_exists", undefined, "conflict", { reason: "contact_exists" }],
  ["SH409", "portal: token_reused", undefined, "conflict", { reason: "token_reused" }],
  ["53400", "portal: contact_cap", undefined, "limit_reached", { reason: "contact_cap" }],
  ["53400", "portal: comment_cap", undefined, "limit_reached", { reason: "comment_cap" }],
  ["53400", "comment: comment_cap", undefined, "limit_reached", { reason: "comment_cap" }],
  ["53400", "role_create: role_cap", undefined, "limit_reached", { reason: "role_cap" }],
  [
    "53400",
    "organization_member_remove: workspace_cap",
    undefined,
    "limit_reached",
    { reason: "workspace_cap" },
  ],
  ["42501", "snippet: refused", undefined, "not_found", undefined],
  ["42501", "hashtag_group: refused", undefined, "not_found", undefined],
  ["42501", "template: refused", undefined, "not_found", undefined],
  ["42501", "idea: refused", undefined, "not_found", undefined],
  ["42501", "mention_cache: refused", undefined, "not_found", undefined],
  ["22023", "mention_cache: at most 10 entries", undefined, "validation_failed", undefined],
  ["53400", "queue: at most 50 queues per workspace", undefined, "limit_reached", undefined],
  ["53400", "label: some other limit", undefined, "limit_reached", undefined],
  ["42501", "label: refused", undefined, "not_found", undefined],
  ["42501", "campaign: refused", undefined, "not_found", undefined],
  ["22023", "label: the name or colour is out of bounds", undefined, "validation_failed", undefined],
  ["SH409", "recurrence: recurrence_exists", undefined, "conflict", { reason: "recurrence_exists" }],
  [
    "SH422",
    "recurrence: template_has_no_variant",
    undefined,
    "unprocessable_content",
    { reason: "template_has_no_variant" },
  ],
  ["42501", "recurrence: refused", undefined, "not_found", undefined],
  ["22023", "recurrence: the template is not a draft", undefined, "validation_failed", undefined],
  ["53400", "recurrence: at most 50 rules per workspace", undefined, "limit_reached", undefined],
  ["SH422", "media_register: storage_full", undefined, "unprocessable_content", { reason: "storage_full" }],
  ["SH422", "media_mark_uploaded: too_large", undefined, "unprocessable_content", { reason: "too_large" }],
  ["42501", "resolve_operation: refused", undefined, "not_found", undefined],
  [
    "22023",
    "resolve_operation: the kind or its arguments are not valid",
    undefined,
    "validation_failed",
    undefined,
  ],
  ["SH409", "resolve_operation: dismiss is not allowed from this state", undefined, "conflict", undefined],
  [
    "SH409",
    "resolve_operation: the channel is not connected, reconnect it first",
    undefined,
    "conflict",
    { reason: "channel_not_connected" },
  ],
  [
    "SH409",
    "workspace_notes_save: version_changed",
    "current_version 7",
    "conflict",
    { reason: "version_changed", current_version: 7 },
  ],
  [
    "SH409",
    "workspace_notes_save: version_changed",
    "current_version soon",
    "conflict",
    { reason: "version_changed" },
  ],
  ["SH403", "approval: one_decider", undefined, "forbidden", { reason: "one_decider" }],
  ["SH409", "approval: stale_version", undefined, "conflict", { reason: "stale_version" }],
  ["SH409", "notification_target: version_changed", undefined, "conflict", { reason: "version_changed" }],
  [
    "SH422",
    "notification_target: wrong_state",
    undefined,
    "unprocessable_content",
    { reason: "wrong_state" },
  ],
  [
    "SH409",
    "ledger_settled_guard: the part is already published",
    undefined,
    "conflict",
    { reason: "already_published" },
  ],
  [
    "SH409",
    "audit_export_request: workspace_archived",
    undefined,
    "conflict",
    { reason: "workspace_archived" },
  ],
  [
    "SH409",
    "workspace_branding_save: workspace_archived",
    undefined,
    "conflict",
    { reason: "workspace_archived" },
  ],
  [
    "SH409",
    "audit_retention_set: workspace_archived",
    undefined,
    "conflict",
    { reason: "workspace_archived" },
  ],
  ["SH409", "resume_target_parts: post_removed", undefined, "conflict", { reason: "post_removed" }],
  ["SH410", `${ACCEPT}: used`, DETAIL, UNUSABLE, { reason: "used" }],
  // The expiry only, and never the inviter's name.
  ["SH410", `${ACCEPT}: expired`, DETAIL, UNUSABLE, { reason: "expired", expires_at: EXPIRES }],
  ["SH410", `${ACCEPT}: expired`, "expires soon", UNUSABLE, { reason: "expired" }],
];

// [the refusal, the actions the server lists beside it: the copy to a draft is always one]
const WRITE_REFUSALS: [string, string[]][] = [
  ["post_in_flight", ["duplicate"]],
  ["use_edit", ["edit", "duplicate"]],
  ["variant_has_history", ["duplicate"]],
  ["post_archived", ["duplicate"]],
];

describe("the four write refusals of a post", () => {
  it.each(WRITE_REFUSALS)("%s carries its reason and the actions %j", (reason, actions) => {
    const refusal = definerRefusal(raised("SH409", `post: ${reason}`));
    expect([refusal?.code, refusal?.details]).toEqual(["conflict", { reason, actions }]);
  });
});

describe("the refusals of a move", () => {
  it.each([
    ["post_unknown_state", ["duplicate"]],
    ["post_not_scheduled", ["duplicate"]],
  ])("%s carries its reason and the actions %j", (reason, actions) => {
    const refusal = definerRefusal(raised("SH409", `post: ${reason}`));
    expect([refusal?.code, refusal?.details]).toEqual(["conflict", { reason, actions }]);
  });

  it.each([
    ["SH422", "post: in_the_past", "unprocessable_content"],
    ["SH409", "post: version_changed", "conflict"],
  ])("%s %s maps to %s with its reason", (state, message, code) => {
    const refusal = definerRefusal(raised(state, message));
    expect([refusal?.code, refusal?.details?.reason]).toEqual([code, message.slice("post: ".length)]);
  });
});

describe("definerRefusal", () => {
  it.each(MAPPED)("%s %s maps to %s", (state, message, detail, code, details) => {
    const refusal = definerRefusal(raised(state, message, detail));
    expect([refusal?.code, refusal?.details]).toEqual([code, details]);
  });

  it.each([
    ["workspace_create", "retry after 42 seconds", 42],
    ["organization_create", "retry after 3600 seconds", 3600],
  ])("SH429 from %s maps to too_many_requests with %s", (name, detail, seconds) => {
    const refusal = definerRefusal(raised("SH429", `${name}: rate_limited`, detail));
    expect([refusal?.code, refusal?.retryAfterSeconds]).toEqual(["too_many_requests", seconds]);
  });

  it.each([
    ["SH429", "member_remove: rate_limited", "retry after 5 seconds"],
    ["SH429", "workspace_create: rate_limited", "retry after soon"],
  ])("%s %s with DETAIL %j is not a refusal with a valid retry time", (state, message, detail) => {
    expect(definerRefusal(raised(state, message, detail))?.retryAfterSeconds).toBeUndefined();
  });

  it.each([
    ["SH403", "some_other_function: email_mismatch"],
    ["23505", "invitation_create: duplicate"],
    ["SH409", "my_workspaces: last_owner"],
  ])("%s %s is not a refusal", (state, message) => {
    expect(definerRefusal(raised(state, message))).toBeUndefined();
  });
});
