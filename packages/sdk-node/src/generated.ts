// Written by scripts/sdk-generate.mjs from apps/api/openapi/v1.json. Do not edit.

import { type CallOptions, Transport } from "./request.js";

export type GetMeAnswer = {
  data: {
    principal: { kind: "api_key" | "oauth_grant" | (string & {}); name: string | null };
    workspaces: Array<{
      id: string;
      name: string;
      scopes: Array<
        | "posts:read"
        | "posts:create"
        | "posts:schedule"
        | "posts:delete"
        | "drafts:create"
        | "channels:read"
        | "channels:manage"
        | "webhooks:manage"
        | "requests:read"
        | "inbox:read"
        | "inbox:read_dm"
        | "analytics:read"
        | "media:read"
        | "approvals:decide"
        | (string & {})
      >;
    }>;
  };
};

export type GetAgentBudgetAnswer = {
  data: { daily_post_cap: number; posts_left_today: number; posts_used_today: number; resets_at: string };
};

export type DecideApprovalRequestBody = { decision: "approve" | "request_changes" | "reject"; note?: string };

export type DecideApprovalRequestAnswer = {
  data: {
    outcome: "recorded" | "approved" | "rejected" | "changes_requested" | "stale_version" | (string & {});
    request_state: string;
  };
};

export type ListChannelsAnswer = {
  data: Array<{
    account_kind: string;
    actions: Array<
      | "connect"
      | "reconnect"
      | "check"
      | "confirm"
      | "disable"
      | "enable"
      | "rename"
      | "disconnect"
      | (string & {})
    >;
    avatar: string | null;
    capabilities?: Array<string>;
    capability_epoch: number;
    connection_state:
      | "connected"
      | "needs_reconnect"
      | "disconnected"
      | "revoked_by_provider"
      | "disabled"
      | "pending_confirmation"
      | (string & {});
    disconnected_at: string | null;
    display_name: string;
    handle: string | null;
    health: string | null;
    health_checked_at: string | null;
    id: string;
    limits?: {
      alt_length?: number;
      caption_length?: number;
      hashtag_max_count?: number;
      media_max_count?: number;
      media_max_count_with_animation?: number;
      media_max_count_with_video?: number;
      text_bytes?: number;
      text_length?: number;
      video_max_count?: number;
    };
    nickname: string | null;
    provider_id: string;
    reconnect_deadline: string | null;
    state_reason: string | null;
    token_expires_at: string | null;
  }>;
  meta: {
    actions: Array<
      | "connect"
      | "reconnect"
      | "check"
      | "confirm"
      | "disable"
      | "enable"
      | "rename"
      | "disconnect"
      | (string & {})
    >;
    next_cursor: string | null;
  };
};

export type GetChannelAnswer = {
  data: {
    account_kind: string;
    actions: Array<
      | "connect"
      | "reconnect"
      | "check"
      | "confirm"
      | "disable"
      | "enable"
      | "rename"
      | "disconnect"
      | (string & {})
    >;
    avatar: string | null;
    capabilities?: Array<string>;
    capability_epoch: number;
    connection_state:
      | "connected"
      | "needs_reconnect"
      | "disconnected"
      | "revoked_by_provider"
      | "disabled"
      | "pending_confirmation"
      | (string & {});
    disconnected_at: string | null;
    display_name: string;
    handle: string | null;
    health: string | null;
    health_checked_at: string | null;
    id: string;
    limits?: {
      alt_length?: number;
      caption_length?: number;
      hashtag_max_count?: number;
      media_max_count?: number;
      media_max_count_with_animation?: number;
      media_max_count_with_video?: number;
      text_bytes?: number;
      text_length?: number;
      video_max_count?: number;
    };
    nickname: string | null;
    provider_id: string;
    reconnect_deadline: string | null;
    state_reason: string | null;
    token_expires_at: string | null;
  };
};

export type UpdateChannelBody = { nickname: string | null };

export type UpdateChannelAnswer = {
  data: {
    account_kind: string;
    actions: Array<
      | "connect"
      | "reconnect"
      | "check"
      | "confirm"
      | "disable"
      | "enable"
      | "rename"
      | "disconnect"
      | (string & {})
    >;
    avatar: string | null;
    capabilities?: Array<string>;
    capability_epoch: number;
    connection_state:
      | "connected"
      | "needs_reconnect"
      | "disconnected"
      | "revoked_by_provider"
      | "disabled"
      | "pending_confirmation"
      | (string & {});
    disconnected_at: string | null;
    display_name: string;
    handle: string | null;
    health: string | null;
    health_checked_at: string | null;
    id: string;
    limits?: {
      alt_length?: number;
      caption_length?: number;
      hashtag_max_count?: number;
      media_max_count?: number;
      media_max_count_with_animation?: number;
      media_max_count_with_video?: number;
      text_bytes?: number;
      text_length?: number;
      video_max_count?: number;
    };
    nickname: string | null;
    provider_id: string;
    reconnect_deadline: string | null;
    state_reason: string | null;
    token_expires_at: string | null;
  };
};

export type ReadLinkCardBody = { url: string };

export type ReadLinkCardAnswer = {
  data: {
    card: {
      description: string;
      image?: { media_id: string; sha256: string };
      title: string;
      uri: string;
    } | null;
  };
};

export type CreateMediaBody = { byte_size: number; file_name: string; mime: string; sha256: string };

export type CreateMediaAnswer = {
  data: {
    duplicate: boolean;
    headers?: { "content-type"?: string; "if-none-match"?: string; "x-amz-checksum-sha256"?: string };
    id: string;
    part_size?: number;
    url?: string;
  };
};

export type ImportMediaBody = { file_name?: string; url: string };

export type ImportMediaAnswer = { data: { duplicate: boolean; id: string } };

export type GetMediaAnswer = {
  data: {
    actions: Array<"edit" | "delete" | (string & {})>;
    alt_text: string | null;
    byte_size: number | null;
    created_at: string;
    derivatives: { stripped?: string; thumb?: string };
    duration_ms: number | null;
    file_name: string;
    height: number | null;
    id: string;
    in_library: boolean;
    mime: string | null;
    post_count: number;
    reject_reason: string | null;
    sha256: string | null;
    source: "upload" | "url_import" | "ai" | "editor" | (string & {});
    state: "pending_upload" | "uploaded" | "scanning" | "processing" | "ready" | "rejected" | (string & {});
    tags: Array<string>;
    width: number | null;
  };
};

export type CompleteMediaAnswer = { data: { duplicate: boolean; id: string } };

export type ListMediaPartsAnswer = {
  data: { part_count: number; part_size: number; parts: Array<{ number: number; size: number }> };
};

export type CreateMediaPartUrlsBody = { parts: Array<{ number: number; sha256: string }> };

export type CreateMediaPartUrlsAnswer = {
  data: {
    parts: Array<{
      headers: { "content-type"?: string; "x-amz-checksum-sha256"?: string };
      number: number;
      url: string;
    }>;
  };
};

export type BulkDeletePostsBody = { post_ids: Array<string> };

export type BulkDeletePostsAnswer = {
  data: { rows: Array<{ outcome: "done" | "refused" | (string & {}); post_id: string; reason?: string }> };
};

export type BulkLabelPostsBody = { label_ids: Array<string>; post_ids: Array<string> };

export type BulkLabelPostsAnswer = {
  data: { rows: Array<{ outcome: "done" | "refused" | (string & {}); post_id: string; reason?: string }> };
};

export type BulkReschedulePostsBody = {
  confirm_approval_reset?: boolean;
  posts: Array<{ first_due_at: string; post_id: string }>;
  shift_days: number;
};

export type BulkReschedulePostsAnswer = {
  data: {
    rows: Array<{
      outcome: "done" | "refused" | (string & {});
      post_id: string;
      reason?: string;
      state?: "scheduled" | "needs_approval" | (string & {});
    }>;
  };
};

export type ListPostsAnswer = {
  data: Array<{
    author_id: string | null;
    author_kind: string;
    current_version_id: string;
    excerpt: string | null;
    id: string;
    labels: Array<{ colour: string; id: string; name: string }>;
    published_count: number;
    state:
      | "draft"
      | "in_review"
      | "changes_requested"
      | "approved"
      | "scheduled"
      | "publishing"
      | "published"
      | "partially_published"
      | "needs_attention"
      | "failed"
      | "missed"
      | "archived"
      | (string & {});
    status:
      | "draft"
      | "in_review"
      | "changes_requested"
      | "approved"
      | "scheduled"
      | "publishing"
      | "published"
      | "partially_published"
      | "needs_attention"
      | "failed"
      | "missed"
      | "archived"
      | (string & {});
    target_count: number;
    targets: Array<{
      channel_id: string;
      channel_name: string | null;
      due_at: string | null;
      due_disambiguation: string | null;
      due_tz: string | null;
      hold_reason: string | null;
      local_due: string | null;
      locale: string | null;
      operation_kind: string | null;
      operation_state: string | null;
      presence: string;
      published_at: string | null;
      schedule_state: string;
      unscheduled_change: boolean;
      variant_id: string;
    }>;
    updated_at: string;
  }>;
  meta: { next_cursor: string | null };
};

export type CreatePostBody = {
  draft: {
    variants: Array<{
      ai_assisted?: { generation_ids: Array<string>; level?: "some" | "full" };
      card?: {
        description: string;
        image?: { media_id: string; sha256: string };
        title: string;
        uri: string;
      };
      channel_id: string;
      locale: string | null;
      media: Array<{ alt_text?: string | null; crop: Record<string, unknown> | null; media_id: string }>;
      parts: Array<{ kind: "thread_reply" | "first_comment"; text: string }>;
      post_type:
        | "text"
        | "image"
        | "multi_image"
        | "video"
        | "document"
        | "article"
        | "reel"
        | "story"
        | "event"
        | "offer";
      settings: Record<string, unknown>;
      text: string;
    }>;
  };
};

export type CreatePostAnswer = {
  data: {
    id: string;
    state:
      | "draft"
      | "in_review"
      | "changes_requested"
      | "approved"
      | "scheduled"
      | "publishing"
      | "published"
      | "partially_published"
      | "needs_attention"
      | "failed"
      | "missed"
      | "archived"
      | (string & {});
    version_id: string;
  };
};

export type ValidatePostBody = {
  draft: {
    variants: Array<{
      ai_assisted?: { generation_ids: Array<string>; level?: "some" | "full" };
      card?: {
        description: string;
        image?: { media_id: string; sha256: string };
        title: string;
        uri: string;
      };
      channel_id: string;
      locale: string | null;
      media: Array<{ alt_text?: string | null; crop: Record<string, unknown> | null; media_id: string }>;
      parts: Array<{ kind: "thread_reply" | "first_comment"; text: string }>;
      post_type:
        | "text"
        | "image"
        | "multi_image"
        | "video"
        | "document"
        | "article"
        | "reel"
        | "story"
        | "event"
        | "offer";
      settings: Record<string, unknown>;
      text: string;
    }>;
  };
  due_tz?: string;
  fold?: "earlier" | "later";
  local_due?: string;
};

export type ValidatePostAnswer = {
  data: {
    channels: Array<{
      channel_id: string;
      counts: Array<{ counted_length: number; field: string; limit?: number; part_index?: number }>;
      issues: Array<{
        actual?: number;
        code: string;
        field: string;
        fix_hint: string;
        limit?: number;
        media_id?: string;
        part_index?: number;
      }>;
      valid: boolean;
    }>;
    valid: boolean;
  };
};

export type DeletePostBody = { variant_ids?: Array<string> };

export type DeletePostAnswer =
  | {
      data: {
        operation_ids: Array<string>;
        outcome: "ok" | "needs_approval" | (string & {});
        post_id: string;
        request_id: string | null;
        state:
          | "draft"
          | "in_review"
          | "changes_requested"
          | "approved"
          | "scheduled"
          | "publishing"
          | "published"
          | "partially_published"
          | "needs_attention"
          | "failed"
          | "missed"
          | "archived"
          | (string & {});
      };
    }
  | undefined;

export type GetPostAnswer = {
  data: {
    activity: {
      entries: Array<{
        action:
          | "post.created"
          | "post.edited"
          | "post.scheduled"
          | "post.publish_now"
          | "post.queued"
          | "post.unscheduled"
          | "post.rescheduled"
          | "post.discarded"
          | "post.resumed"
          | "post.held"
          | "post.released"
          | "post.went_out"
          | "post.edit_requested"
          | "post.delete_requested"
          | "approval.requested"
          | "approval.decided"
          | "approval.undone"
          | "approval.withdrawn"
          | "approval.ask_cancelled"
          | "operation.cancelled"
          | "operation.resolved"
          | (string & {});
        actor: {
          name: string | null;
          type: "member" | "client" | "api_key" | "app" | "removed" | (string & {});
        };
        at: string;
        decision?: "approve" | "request_changes" | "reject" | (string & {});
        handed_by?: { name: string | null };
        resolution?:
          | "attest_published"
          | "attest_not_executed"
          | "supersede"
          | "dismiss"
          | "publish_late"
          | "reschedule"
          | "drop"
          | "confirm_removed"
          | (string & {});
      }>;
      has_more: boolean;
      older_removed: boolean;
    };
    approval_asked: boolean;
    approval_covers: boolean;
    approval_reviewers?: Array<{
      kind: "members" | "role" | "portal" | (string & {});
      min_approvals: number;
      names: Array<string>;
      role_label: string | null;
      step_no: number;
    }>;
    author_id: string | null;
    author_kind: string;
    campaign: { archived: boolean; colour: string; id: string; name: string } | null;
    can_ask_approval: boolean;
    can_cancel_ask: boolean;
    created_at: string;
    current_version_id: string;
    first_confirmed: boolean;
    id: string;
    labels: Array<{ colour: string; id: string; name: string }>;
    state:
      | "draft"
      | "in_review"
      | "changes_requested"
      | "approved"
      | "scheduled"
      | "publishing"
      | "published"
      | "partially_published"
      | "needs_attention"
      | "failed"
      | "missed"
      | "archived"
      | (string & {});
    status:
      | "draft"
      | "in_review"
      | "changes_requested"
      | "approved"
      | "scheduled"
      | "publishing"
      | "published"
      | "partially_published"
      | "needs_attention"
      | "failed"
      | "missed"
      | "archived"
      | (string & {});
    targets: Array<{
      actions: Array<
        | "schedule"
        | "publish_now"
        | "unschedule"
        | "cancel"
        | "resolve"
        | "edit"
        | "delete"
        | "duplicate"
        | (string & {})
      >;
      attempts?: Array<{
        attempt_no: number;
        effect: string;
        error_class: string | null;
        finished_at: string | null;
        http_status: number | null;
        started_at: string;
        step: string;
      }>;
      channel_id: string;
      channel_name: string | null;
      confirming: boolean;
      confirms: boolean;
      copy_failed?: boolean;
      due_at: string | null;
      due_disambiguation: string | null;
      due_tz: string | null;
      evidence?: Array<{
        kind: string;
        level: string;
        observed_at: string;
        outcome_kind: string | null;
        permalink: string | null;
      }>;
      hold_reason: string | null;
      local_due: string | null;
      locale: string | null;
      operation: {
        already_published: boolean;
        effect: string;
        id: string;
        kind: string;
        part_index: number;
        reason_code: string | null;
        resolutions: Array<{ kind: string; step_up: boolean }>;
        state: string;
      } | null;
      parts?: Array<{ part_index: number; state: string }>;
      presence: string;
      published_at: string | null;
      schedule_state: string;
      sent: { settings: Record<string, unknown>; text: string } | null;
      settings: Record<string, unknown>;
      unscheduled_change: boolean;
      variant_id: string;
    }>;
    updated_at: string;
    variants: Array<{
      ai_assisted?: { generation_ids: Array<string>; level: "some" | "full" | (string & {}) };
      card?: {
        description: string;
        image?: { media_id: string; sha256: string };
        title: string;
        uri: string;
      };
      channel_id: string;
      id: string;
      locale: string | null;
      media: Array<{
        alt_text: string | null;
        crop: Record<string, unknown> | null;
        media_id: string;
        position: number;
      }>;
      parts: Array<{ kind: string; text: string }>;
      post_type: string;
      settings: Record<string, unknown>;
      text: string;
    }>;
  };
};

export type UpdatePostBody = {
  draft: {
    variants: Array<{
      ai_assisted?: { generation_ids: Array<string>; level?: "some" | "full" };
      card?: {
        description: string;
        image?: { media_id: string; sha256: string };
        title: string;
        uri: string;
      };
      channel_id: string;
      locale: string | null;
      media: Array<{ alt_text?: string | null; crop: Record<string, unknown> | null; media_id: string }>;
      parts: Array<{ kind: "thread_reply" | "first_comment"; text: string }>;
      post_type:
        | "text"
        | "image"
        | "multi_image"
        | "video"
        | "document"
        | "article"
        | "reel"
        | "story"
        | "event"
        | "offer";
      settings: Record<string, unknown>;
      text: string;
    }>;
  };
};

export type UpdatePostAnswer = { data: { id: string; pending_changes: Array<string>; version_id: string } };

export type EditPublishedPostBody = {
  draft: {
    variants: Array<{
      ai_assisted?: { generation_ids: Array<string>; level?: "some" | "full" };
      card?: {
        description: string;
        image?: { media_id: string; sha256: string };
        title: string;
        uri: string;
      };
      channel_id: string;
      locale: string | null;
      media: Array<{ alt_text?: string | null; crop: Record<string, unknown> | null; media_id: string }>;
      parts: Array<{ kind: "thread_reply" | "first_comment"; text: string }>;
      post_type:
        | "text"
        | "image"
        | "multi_image"
        | "video"
        | "document"
        | "article"
        | "reel"
        | "story"
        | "event"
        | "offer";
      settings: Record<string, unknown>;
      text: string;
    }>;
  };
};

export type EditPublishedPostAnswer = {
  data: {
    id: string;
    operation_ids: Array<string>;
    outcome: "ok" | "needs_approval" | (string & {});
    request_id: string | null;
    version_id: string;
  };
};

export type PublishPostBody = { require_approval?: boolean; variant_ids?: Array<string> };

export type PublishPostAnswer = {
  data: {
    outcome: "scheduled" | "needs_approval" | (string & {});
    post_id: string;
    request_id: string | null;
    state:
      | "draft"
      | "in_review"
      | "changes_requested"
      | "approved"
      | "scheduled"
      | "publishing"
      | "published"
      | "partially_published"
      | "needs_attention"
      | "failed"
      | "missed"
      | "archived"
      | (string & {});
    variant_ids: Array<string>;
    warnings?: Array<{ count: number; reason: "shortener_failed" | (string & {}); variant: string }>;
  };
};

export type QueuePostBody = {
  due_tz?: string;
  fold?: "earlier" | "later";
  local_due?: string;
  queue_id?: string;
  require_approval?: boolean;
  slot_at?: string;
  variant_ids?: Array<string>;
};

export type QueuePostAnswer = {
  data: {
    due_at: string | null;
    outcome: "scheduled" | "needs_approval" | (string & {});
    post_id: string;
    queue_id: string;
    slot_at: string | null;
    variant_ids: Array<string>;
    warnings?: Array<{ count: number; reason: "shortener_failed" | (string & {}); variant: string }>;
  };
};

export type ResumeThreadBody = { channel_id: string; variant_id?: string };

export type ResumeThreadAnswer = {
  data: {
    outcome: "resumed" | (string & {});
    post_id: string;
    state:
      | "draft"
      | "in_review"
      | "changes_requested"
      | "approved"
      | "scheduled"
      | "publishing"
      | "published"
      | "partially_published"
      | "needs_attention"
      | "failed"
      | "missed"
      | "archived"
      | (string & {});
    variants: Array<{ locale: string | null; next_part_index: number; variant_id: string }>;
  };
};

export type SchedulePostBody = {
  due_tz?: string;
  fold?: "earlier" | "later";
  local_due: string;
  require_approval?: boolean;
  variant_ids?: Array<string>;
};

export type SchedulePostAnswer = {
  data: {
    due_at: string;
    due_disambiguation: "earlier" | "later" | (string & {}) | null;
    due_tz: string;
    local_due: string;
    outcome: "scheduled" | "needs_approval" | (string & {});
    post_id: string;
    request_id: string | null;
    state:
      | "draft"
      | "in_review"
      | "changes_requested"
      | "approved"
      | "scheduled"
      | "publishing"
      | "published"
      | "partially_published"
      | "needs_attention"
      | "failed"
      | "missed"
      | "archived"
      | (string & {});
    variant_ids: Array<string>;
    warnings?: Array<{ count: number; reason: "shortener_failed" | (string & {}); variant: string }>;
  };
};

export type UnschedulePostBody = { variant_ids?: Array<string> };

export type UnschedulePostAnswer = {
  data: {
    post_id: string;
    state:
      | "draft"
      | "in_review"
      | "changes_requested"
      | "approved"
      | "scheduled"
      | "publishing"
      | "published"
      | "partially_published"
      | "needs_attention"
      | "failed"
      | "missed"
      | "archived"
      | (string & {});
    variant_ids: Array<string>;
  };
};

export type ArrangeQueueBody = {
  confirm_approval_reset?: boolean;
  moves: Array<{ post_id: string; slot_at: string }>;
  version: number;
};

export type ArrangeQueueAnswer = {
  data: { moved: Array<{ outcome: string; post_id: string; slot_at: string }>; version?: number };
};

export type ListRequestsAnswer = {
  data: Array<{
    at: string;
    deprecation?: { replacement: string; sunset: string };
    duration_ms: number;
    method: string;
    principal: { id: string; kind: "api_key" | "app" | "removed" | (string & {}); name: string | null };
    request_id: string;
    route: string;
    status: number;
    tool: string | null;
  }>;
  meta: { next_cursor: string | null };
};

export type ListWebhookEndpointsAnswer = {
  data: Array<{
    consecutive_failures: number;
    created_at: string;
    event_types: Array<string>;
    id: string;
    last_response: { at: string; class: string; status: number | null } | null;
    overlap_until: string | null;
    status: "active" | "disabled_failures" | "disabled_by_user" | (string & {});
    updated_at: string;
    url: string;
    version: number;
  }>;
  meta: { next_cursor: string | null };
};

export type CreateWebhookEndpointBody = {
  event_types: Array<
    | "operation.published"
    | "operation.failed"
    | "operation.cancelled"
    | "operation.missed"
    | "operation.superseded_after_unknown_outcome"
    | "operation.needs_human"
    | "operation.unknown_external_state"
    | "operation.unverified"
    | "approval.requested"
    | "approval.decided"
    | "post.created"
    | "post.scheduled"
    | "post.partially_published"
    | "post.edit_published"
    | "post.edit_failed"
    | "post.deleted"
    | "post.delete_failed"
    | "channel.connected"
    | "channel.updated"
    | "channel.disconnected"
    | "channel.needs_reconnect"
  >;
  url: string;
};

export type CreateWebhookEndpointAnswer = {
  data: {
    consecutive_failures?: number;
    created_at?: string;
    event_types?: Array<string>;
    id: string;
    last_response?: { at: string; class: string; status: number | null } | null;
    notes?: Array<string>;
    overlap_until?: string | null;
    secret?: string;
    status?: "active" | "disabled_failures" | "disabled_by_user" | (string & {});
    updated_at?: string;
    url?: string;
    version: number;
  };
};

export type DeleteWebhookEndpointAnswer = { data: { id: string } };

export type GetWebhookEndpointAnswer = {
  data: {
    consecutive_failures: number;
    created_at: string;
    event_types: Array<string>;
    id: string;
    last_response: { at: string; class: string; status: number | null } | null;
    overlap_until: string | null;
    status: "active" | "disabled_failures" | "disabled_by_user" | (string & {});
    updated_at: string;
    url: string;
    version: number;
  };
};

export type UpdateWebhookEndpointBody = {
  enabled?: boolean;
  event_types?: Array<
    | "operation.published"
    | "operation.failed"
    | "operation.cancelled"
    | "operation.missed"
    | "operation.superseded_after_unknown_outcome"
    | "operation.needs_human"
    | "operation.unknown_external_state"
    | "operation.unverified"
    | "approval.requested"
    | "approval.decided"
    | "post.created"
    | "post.scheduled"
    | "post.partially_published"
    | "post.edit_published"
    | "post.edit_failed"
    | "post.deleted"
    | "post.delete_failed"
    | "channel.connected"
    | "channel.updated"
    | "channel.disconnected"
    | "channel.needs_reconnect"
  >;
  url?: string;
};

export type UpdateWebhookEndpointAnswer = {
  data: {
    consecutive_failures?: number;
    created_at?: string;
    event_types?: Array<string>;
    id: string;
    last_response?: { at: string; class: string; status: number | null } | null;
    notes?: Array<string>;
    overlap_until?: string | null;
    secret?: string;
    status?: "active" | "disabled_failures" | "disabled_by_user" | (string & {});
    updated_at?: string;
    url?: string;
    version: number;
  };
};

export type ListWebhookDeliveriesAnswer = {
  data: Array<{
    attempt: number;
    attempted_at: string | null;
    class: string | null;
    duration_ms: number | null;
    event_id: string;
    event_type: string;
    excerpt: string;
    id: string;
    next_attempt_at: string | null;
    response_status: number | null;
    sequence: number;
    status: "pending" | "delivered" | "failed" | "cancelled" | (string & {});
  }>;
  meta: { next_cursor: string | null };
};

export type RedeliverWebhookBody = Record<string, never>;

export type RedeliverWebhookAnswer = {
  data: {
    attempt: number;
    attempted_at: string | null;
    class: string | null;
    duration_ms: number | null;
    event_id: string;
    event_type: string;
    excerpt: string;
    id: string;
    next_attempt_at: string | null;
    response_status: number | null;
    sequence: number;
    status: "pending" | "delivered" | "failed" | "cancelled" | (string & {});
  };
};

export type RotateWebhookSecretBody = Record<string, never>;

export type RotateWebhookSecretAnswer = {
  data: {
    consecutive_failures?: number;
    created_at?: string;
    event_types?: Array<string>;
    id: string;
    last_response?: { at: string; class: string; status: number | null } | null;
    notes?: Array<string>;
    overlap_until?: string | null;
    secret?: string;
    status?: "active" | "disabled_failures" | "disabled_by_user" | (string & {});
    updated_at?: string;
    url?: string;
    version: number;
  };
};

export type TestWebhookEndpointBody = Record<string, never>;

export type TestWebhookEndpointAnswer = {
  data: { outcome: { class: string; excerpt: string; location_host?: string; status?: number } };
};

export type ListWebhookEventTypesAnswer = {
  data: Array<{ group: string; name: string; version: number }>;
  meta: { next_cursor: string | null };
};

export class Shoutory extends Transport {
  getMe(input?: Record<string, never>, options?: CallOptions): Promise<GetMeAnswer> {
    return this.send<GetMeAnswer>(
      { method: "GET", path: "/api/v1/me", query: [], keyed: false },
      input,
      options,
    );
  }

  getAgentBudget(input: { workspace_id: string }, options?: CallOptions): Promise<GetAgentBudgetAnswer> {
    return this.send<GetAgentBudgetAnswer>(
      { method: "GET", path: "/api/v1/workspaces/{workspace_id}/agent-budget", query: [], keyed: false },
      input,
      options,
    );
  }

  decideApprovalRequest(
    input: { workspace_id: string; request_id: string; body: DecideApprovalRequestBody },
    options?: CallOptions,
  ): Promise<DecideApprovalRequestAnswer> {
    return this.send<DecideApprovalRequestAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/approval-requests/{request_id}/decide",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  listChannels(
    input: { workspace_id: string; cursor?: string; limit?: number },
    options?: CallOptions,
  ): Promise<ListChannelsAnswer> {
    return this.send<ListChannelsAnswer>(
      {
        method: "GET",
        path: "/api/v1/workspaces/{workspace_id}/channels",
        query: ["cursor", "limit"],
        keyed: false,
      },
      input,
      options,
    );
  }

  getChannel(
    input: { workspace_id: string; channel_id: string },
    options?: CallOptions,
  ): Promise<GetChannelAnswer> {
    return this.send<GetChannelAnswer>(
      {
        method: "GET",
        path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}",
        query: [],
        keyed: false,
      },
      input,
      options,
    );
  }

  updateChannel(
    input: { workspace_id: string; channel_id: string; body: UpdateChannelBody },
    options?: CallOptions,
  ): Promise<UpdateChannelAnswer> {
    return this.send<UpdateChannelAnswer>(
      {
        method: "PATCH",
        path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}",
        query: [],
        keyed: false,
        body: true,
      },
      input,
      options,
    );
  }

  readLinkCard(
    input: { workspace_id: string; body: ReadLinkCardBody },
    options?: CallOptions,
  ): Promise<ReadLinkCardAnswer> {
    return this.send<ReadLinkCardAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/link-card",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  createMedia(
    input: { workspace_id: string; body: CreateMediaBody },
    options?: CallOptions,
  ): Promise<CreateMediaAnswer> {
    return this.send<CreateMediaAnswer>(
      { method: "POST", path: "/api/v1/workspaces/{workspace_id}/media", query: [], keyed: true, body: true },
      input,
      options,
    );
  }

  importMedia(
    input: { workspace_id: string; body: ImportMediaBody },
    options?: CallOptions,
  ): Promise<ImportMediaAnswer> {
    return this.send<ImportMediaAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/media/import",
        query: [],
        keyed: true,
        body: true,
        limitMs: 90000,
      },
      input,
      options,
    );
  }

  getMedia(
    input: { workspace_id: string; media_id: string },
    options?: CallOptions,
  ): Promise<GetMediaAnswer> {
    return this.send<GetMediaAnswer>(
      { method: "GET", path: "/api/v1/workspaces/{workspace_id}/media/{media_id}", query: [], keyed: false },
      input,
      options,
    );
  }

  completeMedia(
    input: { workspace_id: string; media_id: string },
    options?: CallOptions,
  ): Promise<CompleteMediaAnswer> {
    return this.send<CompleteMediaAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/media/{media_id}/complete",
        query: [],
        keyed: true,
      },
      input,
      options,
    );
  }

  listMediaParts(
    input: { workspace_id: string; media_id: string },
    options?: CallOptions,
  ): Promise<ListMediaPartsAnswer> {
    return this.send<ListMediaPartsAnswer>(
      {
        method: "GET",
        path: "/api/v1/workspaces/{workspace_id}/media/{media_id}/parts",
        query: [],
        keyed: false,
      },
      input,
      options,
    );
  }

  createMediaPartUrls(
    input: { workspace_id: string; media_id: string; body: CreateMediaPartUrlsBody },
    options?: CallOptions,
  ): Promise<CreateMediaPartUrlsAnswer> {
    return this.send<CreateMediaPartUrlsAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/media/{media_id}/parts",
        query: [],
        keyed: false,
        body: true,
      },
      input,
      options,
    );
  }

  bulkDeletePosts(
    input: { workspace_id: string; body: BulkDeletePostsBody },
    options?: CallOptions,
  ): Promise<BulkDeletePostsAnswer> {
    return this.send<BulkDeletePostsAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/post-bulk/delete",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  bulkLabelPosts(
    input: { workspace_id: string; body: BulkLabelPostsBody },
    options?: CallOptions,
  ): Promise<BulkLabelPostsAnswer> {
    return this.send<BulkLabelPostsAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/post-bulk/label",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  bulkReschedulePosts(
    input: { workspace_id: string; body: BulkReschedulePostsBody },
    options?: CallOptions,
  ): Promise<BulkReschedulePostsAnswer> {
    return this.send<BulkReschedulePostsAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/post-bulk/reschedule",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  listPosts(
    input: {
      workspace_id: string;
      cursor?: string;
      limit?: number;
      status?:
        | "draft"
        | "in_review"
        | "changes_requested"
        | "approved"
        | "scheduled"
        | "publishing"
        | "published"
        | "partially_published"
        | "needs_attention"
        | "failed"
        | "missed"
        | "archived";
      labels?: string;
      campaigns?: string;
      q?: string;
      changed_since?: string;
    },
    options?: CallOptions,
  ): Promise<ListPostsAnswer> {
    return this.send<ListPostsAnswer>(
      {
        method: "GET",
        path: "/api/v1/workspaces/{workspace_id}/posts",
        query: ["cursor", "limit", "status", "labels", "campaigns", "q", "changed_since"],
        keyed: false,
      },
      input,
      options,
    );
  }

  createPost(
    input: { workspace_id: string; body: CreatePostBody },
    options?: CallOptions,
  ): Promise<CreatePostAnswer> {
    return this.send<CreatePostAnswer>(
      { method: "POST", path: "/api/v1/workspaces/{workspace_id}/posts", query: [], keyed: true, body: true },
      input,
      options,
    );
  }

  validatePost(
    input: { workspace_id: string; body: ValidatePostBody },
    options?: CallOptions,
  ): Promise<ValidatePostAnswer> {
    return this.send<ValidatePostAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/posts/validate",
        query: [],
        keyed: false,
        body: true,
      },
      input,
      options,
    );
  }

  deletePost(
    input: { workspace_id: string; post_id: string; if_match: string | number; body: DeletePostBody },
    options?: CallOptions,
  ): Promise<DeletePostAnswer> {
    return this.send<DeletePostAnswer>(
      {
        method: "DELETE",
        path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}",
        query: [],
        keyed: true,
        ifMatch: true,
        body: true,
      },
      input,
      options,
    );
  }

  getPost(input: { workspace_id: string; post_id: string }, options?: CallOptions): Promise<GetPostAnswer> {
    return this.send<GetPostAnswer>(
      { method: "GET", path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}", query: [], keyed: false },
      input,
      options,
    );
  }

  updatePost(
    input: { workspace_id: string; post_id: string; if_match: string | number; body: UpdatePostBody },
    options?: CallOptions,
  ): Promise<UpdatePostAnswer> {
    return this.send<UpdatePostAnswer>(
      {
        method: "PATCH",
        path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}",
        query: [],
        keyed: false,
        ifMatch: true,
        body: true,
      },
      input,
      options,
    );
  }

  editPublishedPost(
    input: { workspace_id: string; post_id: string; if_match: string | number; body: EditPublishedPostBody },
    options?: CallOptions,
  ): Promise<EditPublishedPostAnswer> {
    return this.send<EditPublishedPostAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/edit",
        query: [],
        keyed: true,
        ifMatch: true,
        body: true,
      },
      input,
      options,
    );
  }

  publishPost(
    input: { workspace_id: string; post_id: string; if_match?: string | number; body: PublishPostBody },
    options?: CallOptions,
  ): Promise<PublishPostAnswer> {
    return this.send<PublishPostAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/publish",
        query: [],
        keyed: true,
        ifMatch: "optional",
        body: true,
      },
      input,
      options,
    );
  }

  queuePost(
    input: { workspace_id: string; post_id: string; if_match?: string | number; body: QueuePostBody },
    options?: CallOptions,
  ): Promise<QueuePostAnswer> {
    return this.send<QueuePostAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/queue",
        query: [],
        keyed: true,
        ifMatch: "optional",
        body: true,
      },
      input,
      options,
    );
  }

  resumeThread(
    input: { workspace_id: string; post_id: string; body: ResumeThreadBody },
    options?: CallOptions,
  ): Promise<ResumeThreadAnswer> {
    return this.send<ResumeThreadAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/resume",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  schedulePost(
    input: { workspace_id: string; post_id: string; if_match?: string | number; body: SchedulePostBody },
    options?: CallOptions,
  ): Promise<SchedulePostAnswer> {
    return this.send<SchedulePostAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/schedule",
        query: [],
        keyed: true,
        ifMatch: "optional",
        body: true,
      },
      input,
      options,
    );
  }

  unschedulePost(
    input: { workspace_id: string; post_id: string; body: UnschedulePostBody },
    options?: CallOptions,
  ): Promise<UnschedulePostAnswer> {
    return this.send<UnschedulePostAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/unschedule",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  arrangeQueue(
    input: { workspace_id: string; queue_id: string; body: ArrangeQueueBody },
    options?: CallOptions,
  ): Promise<ArrangeQueueAnswer> {
    return this.send<ArrangeQueueAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/queues/{queue_id}/arrange",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  listRequests(
    input: {
      workspace_id: string;
      cursor?: string;
      limit?: number;
      principal?: string;
      status?: "success" | "4xx" | "5xx";
    },
    options?: CallOptions,
  ): Promise<ListRequestsAnswer> {
    return this.send<ListRequestsAnswer>(
      {
        method: "GET",
        path: "/api/v1/workspaces/{workspace_id}/request-log",
        query: ["cursor", "limit", "principal", "status"],
        keyed: false,
      },
      input,
      options,
    );
  }

  listWebhookEndpoints(
    input: { workspace_id: string; cursor?: string; limit?: number },
    options?: CallOptions,
  ): Promise<ListWebhookEndpointsAnswer> {
    return this.send<ListWebhookEndpointsAnswer>(
      {
        method: "GET",
        path: "/api/v1/workspaces/{workspace_id}/webhook-endpoints",
        query: ["cursor", "limit"],
        keyed: false,
      },
      input,
      options,
    );
  }

  createWebhookEndpoint(
    input: { workspace_id: string; body: CreateWebhookEndpointBody },
    options?: CallOptions,
  ): Promise<CreateWebhookEndpointAnswer> {
    return this.send<CreateWebhookEndpointAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/webhook-endpoints",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  deleteWebhookEndpoint(
    input: { workspace_id: string; id: string; if_match: string | number },
    options?: CallOptions,
  ): Promise<DeleteWebhookEndpointAnswer> {
    return this.send<DeleteWebhookEndpointAnswer>(
      {
        method: "DELETE",
        path: "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}",
        query: [],
        keyed: true,
        ifMatch: true,
      },
      input,
      options,
    );
  }

  getWebhookEndpoint(
    input: { workspace_id: string; id: string },
    options?: CallOptions,
  ): Promise<GetWebhookEndpointAnswer> {
    return this.send<GetWebhookEndpointAnswer>(
      {
        method: "GET",
        path: "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}",
        query: [],
        keyed: false,
      },
      input,
      options,
    );
  }

  updateWebhookEndpoint(
    input: { workspace_id: string; id: string; if_match: string | number; body: UpdateWebhookEndpointBody },
    options?: CallOptions,
  ): Promise<UpdateWebhookEndpointAnswer> {
    return this.send<UpdateWebhookEndpointAnswer>(
      {
        method: "PATCH",
        path: "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}",
        query: [],
        keyed: true,
        ifMatch: true,
        body: true,
      },
      input,
      options,
    );
  }

  listWebhookDeliveries(
    input: { workspace_id: string; id: string; cursor?: string; limit?: number },
    options?: CallOptions,
  ): Promise<ListWebhookDeliveriesAnswer> {
    return this.send<ListWebhookDeliveriesAnswer>(
      {
        method: "GET",
        path: "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}/deliveries",
        query: ["cursor", "limit"],
        keyed: false,
      },
      input,
      options,
    );
  }

  redeliverWebhook(
    input: { workspace_id: string; id: string; delivery_id: string; body: RedeliverWebhookBody },
    options?: CallOptions,
  ): Promise<RedeliverWebhookAnswer> {
    return this.send<RedeliverWebhookAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}/deliveries/{delivery_id}/redeliver",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  rotateWebhookSecret(
    input: { workspace_id: string; id: string; body: RotateWebhookSecretBody },
    options?: CallOptions,
  ): Promise<RotateWebhookSecretAnswer> {
    return this.send<RotateWebhookSecretAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}/rotate-secret",
        query: [],
        keyed: true,
        body: true,
      },
      input,
      options,
    );
  }

  testWebhookEndpoint(
    input: { workspace_id: string; id: string; body: TestWebhookEndpointBody },
    options?: CallOptions,
  ): Promise<TestWebhookEndpointAnswer> {
    return this.send<TestWebhookEndpointAnswer>(
      {
        method: "POST",
        path: "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}/test",
        query: [],
        keyed: false,
        body: true,
      },
      input,
      options,
    );
  }

  listWebhookEventTypes(
    input: { workspace_id: string; cursor?: string; limit?: number },
    options?: CallOptions,
  ): Promise<ListWebhookEventTypesAnswer> {
    return this.send<ListWebhookEventTypesAnswer>(
      {
        method: "GET",
        path: "/api/v1/workspaces/{workspace_id}/webhook-event-types",
        query: ["cursor", "limit"],
        keyed: false,
      },
      input,
      options,
    );
  }
}
