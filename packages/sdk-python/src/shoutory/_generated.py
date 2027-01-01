# Written by scripts/sdk-generate.mjs from apps/api/openapi/v1.json. Do not edit.
from typing import Literal, NotRequired, TypedDict, cast

__all__ = [
    "GetMeAnswer",
    "GetAgentBudgetAnswer",
    "DecideApprovalRequestBody",
    "DecideApprovalRequestAnswer",
    "ListChannelsAnswer",
    "GetChannelAnswer",
    "UpdateChannelBody",
    "UpdateChannelAnswer",
    "ReadLinkCardBody",
    "ReadLinkCardAnswer",
    "CreateMediaBody",
    "CreateMediaAnswer",
    "ImportMediaBody",
    "ImportMediaAnswer",
    "GetMediaAnswer",
    "CompleteMediaAnswer",
    "ListMediaPartsAnswer",
    "CreateMediaPartUrlsBody",
    "CreateMediaPartUrlsAnswer",
    "BulkDeletePostsBody",
    "BulkDeletePostsAnswer",
    "BulkLabelPostsBody",
    "BulkLabelPostsAnswer",
    "BulkReschedulePostsBody",
    "BulkReschedulePostsAnswer",
    "ListPostsAnswer",
    "CreatePostBody",
    "CreatePostAnswer",
    "ValidatePostBody",
    "ValidatePostAnswer",
    "DeletePostBody",
    "DeletePostAnswer",
    "GetPostAnswer",
    "UpdatePostBody",
    "UpdatePostAnswer",
    "EditPublishedPostBody",
    "EditPublishedPostAnswer",
    "PublishPostBody",
    "PublishPostAnswer",
    "QueuePostBody",
    "QueuePostAnswer",
    "ResumeThreadBody",
    "ResumeThreadAnswer",
    "SchedulePostBody",
    "SchedulePostAnswer",
    "UnschedulePostBody",
    "UnschedulePostAnswer",
    "ArrangeQueueBody",
    "ArrangeQueueAnswer",
    "ListRequestsAnswer",
    "ListWebhookEndpointsAnswer",
    "CreateWebhookEndpointBody",
    "CreateWebhookEndpointAnswer",
    "DeleteWebhookEndpointAnswer",
    "GetWebhookEndpointAnswer",
    "UpdateWebhookEndpointBody",
    "UpdateWebhookEndpointAnswer",
    "ListWebhookDeliveriesAnswer",
    "RedeliverWebhookBody",
    "RedeliverWebhookAnswer",
    "RotateWebhookSecretBody",
    "RotateWebhookSecretAnswer",
    "TestWebhookEndpointBody",
    "TestWebhookEndpointAnswer",
    "ListWebhookEventTypesAnswer",
]

GetMeAnswerDataPrincipal = TypedDict(
    "GetMeAnswerDataPrincipal",
    {
        "kind": Literal["api_key", "oauth_grant"] | str,
        "name": str | None,
    },
)

GetMeAnswerDataWorkspacesItem = TypedDict(
    "GetMeAnswerDataWorkspacesItem",
    {
        "id": str,
        "name": str,
        "scopes": list[Literal["posts:read", "posts:create", "posts:schedule", "posts:delete", "drafts:create", "channels:read", "channels:manage", "webhooks:manage", "requests:read", "inbox:read", "inbox:read_dm", "analytics:read", "media:read", "approvals:decide"] | str],
    },
)

GetMeAnswerData = TypedDict(
    "GetMeAnswerData",
    {
        "principal": GetMeAnswerDataPrincipal,
        "workspaces": list[GetMeAnswerDataWorkspacesItem],
    },
)

GetMeAnswer = TypedDict(
    "GetMeAnswer",
    {
        "data": GetMeAnswerData,
    },
)

GetAgentBudgetAnswerData = TypedDict(
    "GetAgentBudgetAnswerData",
    {
        "daily_post_cap": int,
        "posts_left_today": int,
        "posts_used_today": int,
        "resets_at": str,
    },
)

GetAgentBudgetAnswer = TypedDict(
    "GetAgentBudgetAnswer",
    {
        "data": GetAgentBudgetAnswerData,
    },
)

DecideApprovalRequestBody = TypedDict(
    "DecideApprovalRequestBody",
    {
        "decision": Literal["approve", "request_changes", "reject"],
        "note": NotRequired[str],
    },
)

DecideApprovalRequestAnswerData = TypedDict(
    "DecideApprovalRequestAnswerData",
    {
        "outcome": Literal["recorded", "approved", "rejected", "changes_requested", "stale_version"] | str,
        "request_state": str,
    },
)

DecideApprovalRequestAnswer = TypedDict(
    "DecideApprovalRequestAnswer",
    {
        "data": DecideApprovalRequestAnswerData,
    },
)

ListChannelsAnswerDataItemLimits = TypedDict(
    "ListChannelsAnswerDataItemLimits",
    {
        "alt_length": NotRequired[float],
        "caption_length": NotRequired[float],
        "hashtag_max_count": NotRequired[float],
        "media_max_count": NotRequired[float],
        "media_max_count_with_animation": NotRequired[float],
        "media_max_count_with_video": NotRequired[float],
        "text_bytes": NotRequired[float],
        "text_length": NotRequired[float],
        "video_max_count": NotRequired[float],
    },
)

ListChannelsAnswerDataItem = TypedDict(
    "ListChannelsAnswerDataItem",
    {
        "account_kind": str,
        "actions": list[Literal["connect", "reconnect", "check", "confirm", "disable", "enable", "rename", "disconnect"] | str],
        "avatar": str | None,
        "capabilities": NotRequired[list[str]],
        "capability_epoch": int,
        "connection_state": Literal["connected", "needs_reconnect", "disconnected", "revoked_by_provider", "disabled", "pending_confirmation"] | str,
        "disconnected_at": str | None,
        "display_name": str,
        "handle": str | None,
        "health": str | None,
        "health_checked_at": str | None,
        "id": str,
        "limits": NotRequired[ListChannelsAnswerDataItemLimits],
        "nickname": str | None,
        "provider_id": str,
        "reconnect_deadline": str | None,
        "state_reason": str | None,
        "token_expires_at": str | None,
    },
)

ListChannelsAnswerMeta = TypedDict(
    "ListChannelsAnswerMeta",
    {
        "actions": list[Literal["connect", "reconnect", "check", "confirm", "disable", "enable", "rename", "disconnect"] | str],
        "next_cursor": str | None,
    },
)

ListChannelsAnswer = TypedDict(
    "ListChannelsAnswer",
    {
        "data": list[ListChannelsAnswerDataItem],
        "meta": ListChannelsAnswerMeta,
    },
)

GetChannelAnswerDataLimits = TypedDict(
    "GetChannelAnswerDataLimits",
    {
        "alt_length": NotRequired[float],
        "caption_length": NotRequired[float],
        "hashtag_max_count": NotRequired[float],
        "media_max_count": NotRequired[float],
        "media_max_count_with_animation": NotRequired[float],
        "media_max_count_with_video": NotRequired[float],
        "text_bytes": NotRequired[float],
        "text_length": NotRequired[float],
        "video_max_count": NotRequired[float],
    },
)

GetChannelAnswerData = TypedDict(
    "GetChannelAnswerData",
    {
        "account_kind": str,
        "actions": list[Literal["connect", "reconnect", "check", "confirm", "disable", "enable", "rename", "disconnect"] | str],
        "avatar": str | None,
        "capabilities": NotRequired[list[str]],
        "capability_epoch": int,
        "connection_state": Literal["connected", "needs_reconnect", "disconnected", "revoked_by_provider", "disabled", "pending_confirmation"] | str,
        "disconnected_at": str | None,
        "display_name": str,
        "handle": str | None,
        "health": str | None,
        "health_checked_at": str | None,
        "id": str,
        "limits": NotRequired[GetChannelAnswerDataLimits],
        "nickname": str | None,
        "provider_id": str,
        "reconnect_deadline": str | None,
        "state_reason": str | None,
        "token_expires_at": str | None,
    },
)

GetChannelAnswer = TypedDict(
    "GetChannelAnswer",
    {
        "data": GetChannelAnswerData,
    },
)

UpdateChannelBody = TypedDict(
    "UpdateChannelBody",
    {
        "nickname": str | None,
    },
)

UpdateChannelAnswerDataLimits = TypedDict(
    "UpdateChannelAnswerDataLimits",
    {
        "alt_length": NotRequired[float],
        "caption_length": NotRequired[float],
        "hashtag_max_count": NotRequired[float],
        "media_max_count": NotRequired[float],
        "media_max_count_with_animation": NotRequired[float],
        "media_max_count_with_video": NotRequired[float],
        "text_bytes": NotRequired[float],
        "text_length": NotRequired[float],
        "video_max_count": NotRequired[float],
    },
)

UpdateChannelAnswerData = TypedDict(
    "UpdateChannelAnswerData",
    {
        "account_kind": str,
        "actions": list[Literal["connect", "reconnect", "check", "confirm", "disable", "enable", "rename", "disconnect"] | str],
        "avatar": str | None,
        "capabilities": NotRequired[list[str]],
        "capability_epoch": int,
        "connection_state": Literal["connected", "needs_reconnect", "disconnected", "revoked_by_provider", "disabled", "pending_confirmation"] | str,
        "disconnected_at": str | None,
        "display_name": str,
        "handle": str | None,
        "health": str | None,
        "health_checked_at": str | None,
        "id": str,
        "limits": NotRequired[UpdateChannelAnswerDataLimits],
        "nickname": str | None,
        "provider_id": str,
        "reconnect_deadline": str | None,
        "state_reason": str | None,
        "token_expires_at": str | None,
    },
)

UpdateChannelAnswer = TypedDict(
    "UpdateChannelAnswer",
    {
        "data": UpdateChannelAnswerData,
    },
)

ReadLinkCardBody = TypedDict(
    "ReadLinkCardBody",
    {
        "url": str,
    },
)

ReadLinkCardAnswerDataCardImage = TypedDict(
    "ReadLinkCardAnswerDataCardImage",
    {
        "media_id": str,
        "sha256": str,
    },
)

ReadLinkCardAnswerDataCard = TypedDict(
    "ReadLinkCardAnswerDataCard",
    {
        "description": str,
        "image": NotRequired[ReadLinkCardAnswerDataCardImage],
        "title": str,
        "uri": str,
    },
)

ReadLinkCardAnswerData = TypedDict(
    "ReadLinkCardAnswerData",
    {
        "card": ReadLinkCardAnswerDataCard | None,
    },
)

ReadLinkCardAnswer = TypedDict(
    "ReadLinkCardAnswer",
    {
        "data": ReadLinkCardAnswerData,
    },
)

CreateMediaBody = TypedDict(
    "CreateMediaBody",
    {
        "byte_size": int,
        "file_name": str,
        "mime": str,
        "sha256": str,
    },
)

CreateMediaAnswerDataHeaders = TypedDict(
    "CreateMediaAnswerDataHeaders",
    {
        "content-type": NotRequired[str],
        "if-none-match": NotRequired[str],
        "x-amz-checksum-sha256": NotRequired[str],
    },
)

CreateMediaAnswerData = TypedDict(
    "CreateMediaAnswerData",
    {
        "duplicate": bool,
        "headers": NotRequired[CreateMediaAnswerDataHeaders],
        "id": str,
        "part_size": NotRequired[int],
        "url": NotRequired[str],
    },
)

CreateMediaAnswer = TypedDict(
    "CreateMediaAnswer",
    {
        "data": CreateMediaAnswerData,
    },
)

ImportMediaBody = TypedDict(
    "ImportMediaBody",
    {
        "file_name": NotRequired[str],
        "url": str,
    },
)

ImportMediaAnswerData = TypedDict(
    "ImportMediaAnswerData",
    {
        "duplicate": bool,
        "id": str,
    },
)

ImportMediaAnswer = TypedDict(
    "ImportMediaAnswer",
    {
        "data": ImportMediaAnswerData,
    },
)

GetMediaAnswerDataDerivatives = TypedDict(
    "GetMediaAnswerDataDerivatives",
    {
        "stripped": NotRequired[str],
        "thumb": NotRequired[str],
    },
)

GetMediaAnswerData = TypedDict(
    "GetMediaAnswerData",
    {
        "actions": list[Literal["edit", "delete"] | str],
        "alt_text": str | None,
        "byte_size": int | None,
        "created_at": str,
        "derivatives": GetMediaAnswerDataDerivatives,
        "duration_ms": int | None,
        "file_name": str,
        "height": int | None,
        "id": str,
        "in_library": bool,
        "mime": str | None,
        "post_count": int,
        "reject_reason": str | None,
        "sha256": str | None,
        "source": Literal["upload", "url_import", "ai", "editor"] | str,
        "state": Literal["pending_upload", "uploaded", "scanning", "processing", "ready", "rejected"] | str,
        "tags": list[str],
        "width": int | None,
    },
)

GetMediaAnswer = TypedDict(
    "GetMediaAnswer",
    {
        "data": GetMediaAnswerData,
    },
)

CompleteMediaAnswerData = TypedDict(
    "CompleteMediaAnswerData",
    {
        "duplicate": bool,
        "id": str,
    },
)

CompleteMediaAnswer = TypedDict(
    "CompleteMediaAnswer",
    {
        "data": CompleteMediaAnswerData,
    },
)

ListMediaPartsAnswerDataPartsItem = TypedDict(
    "ListMediaPartsAnswerDataPartsItem",
    {
        "number": int,
        "size": int,
    },
)

ListMediaPartsAnswerData = TypedDict(
    "ListMediaPartsAnswerData",
    {
        "part_count": int,
        "part_size": int,
        "parts": list[ListMediaPartsAnswerDataPartsItem],
    },
)

ListMediaPartsAnswer = TypedDict(
    "ListMediaPartsAnswer",
    {
        "data": ListMediaPartsAnswerData,
    },
)

CreateMediaPartUrlsBodyPartsItem = TypedDict(
    "CreateMediaPartUrlsBodyPartsItem",
    {
        "number": int,
        "sha256": str,
    },
)

CreateMediaPartUrlsBody = TypedDict(
    "CreateMediaPartUrlsBody",
    {
        "parts": list[CreateMediaPartUrlsBodyPartsItem],
    },
)

CreateMediaPartUrlsAnswerDataPartsItemHeaders = TypedDict(
    "CreateMediaPartUrlsAnswerDataPartsItemHeaders",
    {
        "content-type": NotRequired[str],
        "x-amz-checksum-sha256": NotRequired[str],
    },
)

CreateMediaPartUrlsAnswerDataPartsItem = TypedDict(
    "CreateMediaPartUrlsAnswerDataPartsItem",
    {
        "headers": CreateMediaPartUrlsAnswerDataPartsItemHeaders,
        "number": int,
        "url": str,
    },
)

CreateMediaPartUrlsAnswerData = TypedDict(
    "CreateMediaPartUrlsAnswerData",
    {
        "parts": list[CreateMediaPartUrlsAnswerDataPartsItem],
    },
)

CreateMediaPartUrlsAnswer = TypedDict(
    "CreateMediaPartUrlsAnswer",
    {
        "data": CreateMediaPartUrlsAnswerData,
    },
)

BulkDeletePostsBody = TypedDict(
    "BulkDeletePostsBody",
    {
        "post_ids": list[str],
    },
)

BulkDeletePostsAnswerDataRowsItem = TypedDict(
    "BulkDeletePostsAnswerDataRowsItem",
    {
        "outcome": Literal["done", "refused"] | str,
        "post_id": str,
        "reason": NotRequired[str],
    },
)

BulkDeletePostsAnswerData = TypedDict(
    "BulkDeletePostsAnswerData",
    {
        "rows": list[BulkDeletePostsAnswerDataRowsItem],
    },
)

BulkDeletePostsAnswer = TypedDict(
    "BulkDeletePostsAnswer",
    {
        "data": BulkDeletePostsAnswerData,
    },
)

BulkLabelPostsBody = TypedDict(
    "BulkLabelPostsBody",
    {
        "label_ids": list[str],
        "post_ids": list[str],
    },
)

BulkLabelPostsAnswerDataRowsItem = TypedDict(
    "BulkLabelPostsAnswerDataRowsItem",
    {
        "outcome": Literal["done", "refused"] | str,
        "post_id": str,
        "reason": NotRequired[str],
    },
)

BulkLabelPostsAnswerData = TypedDict(
    "BulkLabelPostsAnswerData",
    {
        "rows": list[BulkLabelPostsAnswerDataRowsItem],
    },
)

BulkLabelPostsAnswer = TypedDict(
    "BulkLabelPostsAnswer",
    {
        "data": BulkLabelPostsAnswerData,
    },
)

BulkReschedulePostsBodyPostsItem = TypedDict(
    "BulkReschedulePostsBodyPostsItem",
    {
        "first_due_at": str,
        "post_id": str,
    },
)

BulkReschedulePostsBody = TypedDict(
    "BulkReschedulePostsBody",
    {
        "confirm_approval_reset": NotRequired[bool],
        "posts": list[BulkReschedulePostsBodyPostsItem],
        "shift_days": int,
    },
)

BulkReschedulePostsAnswerDataRowsItem = TypedDict(
    "BulkReschedulePostsAnswerDataRowsItem",
    {
        "outcome": Literal["done", "refused"] | str,
        "post_id": str,
        "reason": NotRequired[str],
        "state": NotRequired[Literal["scheduled", "needs_approval"] | str],
    },
)

BulkReschedulePostsAnswerData = TypedDict(
    "BulkReschedulePostsAnswerData",
    {
        "rows": list[BulkReschedulePostsAnswerDataRowsItem],
    },
)

BulkReschedulePostsAnswer = TypedDict(
    "BulkReschedulePostsAnswer",
    {
        "data": BulkReschedulePostsAnswerData,
    },
)

ListPostsAnswerDataItemLabelsItem = TypedDict(
    "ListPostsAnswerDataItemLabelsItem",
    {
        "colour": str,
        "id": str,
        "name": str,
    },
)

ListPostsAnswerDataItemTargetsItem = TypedDict(
    "ListPostsAnswerDataItemTargetsItem",
    {
        "channel_id": str,
        "channel_name": str | None,
        "due_at": str | None,
        "due_disambiguation": str | None,
        "due_tz": str | None,
        "hold_reason": str | None,
        "local_due": str | None,
        "locale": str | None,
        "operation_kind": str | None,
        "operation_state": str | None,
        "presence": str,
        "published_at": str | None,
        "schedule_state": str,
        "unscheduled_change": bool,
        "variant_id": str,
    },
)

ListPostsAnswerDataItem = TypedDict(
    "ListPostsAnswerDataItem",
    {
        "author_id": str | None,
        "author_kind": str,
        "current_version_id": str,
        "excerpt": str | None,
        "id": str,
        "labels": list[ListPostsAnswerDataItemLabelsItem],
        "published_count": int,
        "state": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
        "status": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
        "target_count": int,
        "targets": list[ListPostsAnswerDataItemTargetsItem],
        "updated_at": str,
    },
)

ListPostsAnswerMeta = TypedDict(
    "ListPostsAnswerMeta",
    {
        "next_cursor": str | None,
    },
)

ListPostsAnswer = TypedDict(
    "ListPostsAnswer",
    {
        "data": list[ListPostsAnswerDataItem],
        "meta": ListPostsAnswerMeta,
    },
)

CreatePostBodyDraftVariantsItemAiAssisted = TypedDict(
    "CreatePostBodyDraftVariantsItemAiAssisted",
    {
        "generation_ids": list[str],
        "level": NotRequired[Literal["some", "full"]],
    },
)

CreatePostBodyDraftVariantsItemCardImage = TypedDict(
    "CreatePostBodyDraftVariantsItemCardImage",
    {
        "media_id": str,
        "sha256": str,
    },
)

CreatePostBodyDraftVariantsItemCard = TypedDict(
    "CreatePostBodyDraftVariantsItemCard",
    {
        "description": str,
        "image": NotRequired[CreatePostBodyDraftVariantsItemCardImage],
        "title": str,
        "uri": str,
    },
)

CreatePostBodyDraftVariantsItemMediaItem = TypedDict(
    "CreatePostBodyDraftVariantsItemMediaItem",
    {
        "alt_text": NotRequired[str | None],
        "crop": dict[str, object] | None,
        "media_id": str,
    },
)

CreatePostBodyDraftVariantsItemPartsItem = TypedDict(
    "CreatePostBodyDraftVariantsItemPartsItem",
    {
        "kind": Literal["thread_reply", "first_comment"],
        "text": str,
    },
)

CreatePostBodyDraftVariantsItem = TypedDict(
    "CreatePostBodyDraftVariantsItem",
    {
        "ai_assisted": NotRequired[CreatePostBodyDraftVariantsItemAiAssisted],
        "card": NotRequired[CreatePostBodyDraftVariantsItemCard],
        "channel_id": str,
        "locale": str | None,
        "media": list[CreatePostBodyDraftVariantsItemMediaItem],
        "parts": list[CreatePostBodyDraftVariantsItemPartsItem],
        "post_type": Literal["text", "image", "multi_image", "video", "document", "article", "reel", "story", "event", "offer"],
        "settings": dict[str, object],
        "text": str,
    },
)

CreatePostBodyDraft = TypedDict(
    "CreatePostBodyDraft",
    {
        "variants": list[CreatePostBodyDraftVariantsItem],
    },
)

CreatePostBody = TypedDict(
    "CreatePostBody",
    {
        "draft": CreatePostBodyDraft,
    },
)

CreatePostAnswerData = TypedDict(
    "CreatePostAnswerData",
    {
        "id": str,
        "state": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
        "version_id": str,
    },
)

CreatePostAnswer = TypedDict(
    "CreatePostAnswer",
    {
        "data": CreatePostAnswerData,
    },
)

ValidatePostBodyDraftVariantsItemAiAssisted = TypedDict(
    "ValidatePostBodyDraftVariantsItemAiAssisted",
    {
        "generation_ids": list[str],
        "level": NotRequired[Literal["some", "full"]],
    },
)

ValidatePostBodyDraftVariantsItemCardImage = TypedDict(
    "ValidatePostBodyDraftVariantsItemCardImage",
    {
        "media_id": str,
        "sha256": str,
    },
)

ValidatePostBodyDraftVariantsItemCard = TypedDict(
    "ValidatePostBodyDraftVariantsItemCard",
    {
        "description": str,
        "image": NotRequired[ValidatePostBodyDraftVariantsItemCardImage],
        "title": str,
        "uri": str,
    },
)

ValidatePostBodyDraftVariantsItemMediaItem = TypedDict(
    "ValidatePostBodyDraftVariantsItemMediaItem",
    {
        "alt_text": NotRequired[str | None],
        "crop": dict[str, object] | None,
        "media_id": str,
    },
)

ValidatePostBodyDraftVariantsItemPartsItem = TypedDict(
    "ValidatePostBodyDraftVariantsItemPartsItem",
    {
        "kind": Literal["thread_reply", "first_comment"],
        "text": str,
    },
)

ValidatePostBodyDraftVariantsItem = TypedDict(
    "ValidatePostBodyDraftVariantsItem",
    {
        "ai_assisted": NotRequired[ValidatePostBodyDraftVariantsItemAiAssisted],
        "card": NotRequired[ValidatePostBodyDraftVariantsItemCard],
        "channel_id": str,
        "locale": str | None,
        "media": list[ValidatePostBodyDraftVariantsItemMediaItem],
        "parts": list[ValidatePostBodyDraftVariantsItemPartsItem],
        "post_type": Literal["text", "image", "multi_image", "video", "document", "article", "reel", "story", "event", "offer"],
        "settings": dict[str, object],
        "text": str,
    },
)

ValidatePostBodyDraft = TypedDict(
    "ValidatePostBodyDraft",
    {
        "variants": list[ValidatePostBodyDraftVariantsItem],
    },
)

ValidatePostBody = TypedDict(
    "ValidatePostBody",
    {
        "draft": ValidatePostBodyDraft,
        "due_tz": NotRequired[str],
        "fold": NotRequired[Literal["earlier", "later"]],
        "local_due": NotRequired[str],
    },
)

ValidatePostAnswerDataChannelsItemCountsItem = TypedDict(
    "ValidatePostAnswerDataChannelsItemCountsItem",
    {
        "counted_length": int,
        "field": str,
        "limit": NotRequired[float],
        "part_index": NotRequired[int],
    },
)

ValidatePostAnswerDataChannelsItemIssuesItem = TypedDict(
    "ValidatePostAnswerDataChannelsItemIssuesItem",
    {
        "actual": NotRequired[float],
        "code": str,
        "field": str,
        "fix_hint": str,
        "limit": NotRequired[float],
        "media_id": NotRequired[str],
        "part_index": NotRequired[int],
    },
)

ValidatePostAnswerDataChannelsItem = TypedDict(
    "ValidatePostAnswerDataChannelsItem",
    {
        "channel_id": str,
        "counts": list[ValidatePostAnswerDataChannelsItemCountsItem],
        "issues": list[ValidatePostAnswerDataChannelsItemIssuesItem],
        "valid": bool,
    },
)

ValidatePostAnswerData = TypedDict(
    "ValidatePostAnswerData",
    {
        "channels": list[ValidatePostAnswerDataChannelsItem],
        "valid": bool,
    },
)

ValidatePostAnswer = TypedDict(
    "ValidatePostAnswer",
    {
        "data": ValidatePostAnswerData,
    },
)

DeletePostBody = TypedDict(
    "DeletePostBody",
    {
        "variant_ids": NotRequired[list[str]],
    },
)

DeletePostAnswerData = TypedDict(
    "DeletePostAnswerData",
    {
        "operation_ids": list[str],
        "outcome": Literal["ok", "needs_approval"] | str,
        "post_id": str,
        "request_id": str | None,
        "state": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
    },
)

DeletePostAnswer = TypedDict(
    "DeletePostAnswer",
    {
        "data": DeletePostAnswerData,
    },
)

GetPostAnswerDataActivityEntriesItemActor = TypedDict(
    "GetPostAnswerDataActivityEntriesItemActor",
    {
        "name": str | None,
        "type": Literal["member", "client", "api_key", "app", "removed"] | str,
    },
)

GetPostAnswerDataActivityEntriesItemHandedBy = TypedDict(
    "GetPostAnswerDataActivityEntriesItemHandedBy",
    {
        "name": str | None,
    },
)

GetPostAnswerDataActivityEntriesItem = TypedDict(
    "GetPostAnswerDataActivityEntriesItem",
    {
        "action": Literal["post.created", "post.edited", "post.scheduled", "post.publish_now", "post.queued", "post.unscheduled", "post.rescheduled", "post.discarded", "post.resumed", "post.held", "post.released", "post.went_out", "post.edit_requested", "post.delete_requested", "approval.requested", "approval.decided", "approval.undone", "approval.withdrawn", "approval.ask_cancelled", "operation.cancelled", "operation.resolved"] | str,
        "actor": GetPostAnswerDataActivityEntriesItemActor,
        "at": str,
        "decision": NotRequired[Literal["approve", "request_changes", "reject"] | str],
        "handed_by": NotRequired[GetPostAnswerDataActivityEntriesItemHandedBy],
        "resolution": NotRequired[Literal["attest_published", "attest_not_executed", "supersede", "dismiss", "publish_late", "reschedule", "drop", "confirm_removed"] | str],
    },
)

GetPostAnswerDataActivity = TypedDict(
    "GetPostAnswerDataActivity",
    {
        "entries": list[GetPostAnswerDataActivityEntriesItem],
        "has_more": bool,
        "older_removed": bool,
    },
)

GetPostAnswerDataApprovalReviewersItem = TypedDict(
    "GetPostAnswerDataApprovalReviewersItem",
    {
        "kind": Literal["members", "role", "portal"] | str,
        "min_approvals": int,
        "names": list[str],
        "role_label": str | None,
        "step_no": int,
    },
)

GetPostAnswerDataCampaign = TypedDict(
    "GetPostAnswerDataCampaign",
    {
        "archived": bool,
        "colour": str,
        "id": str,
        "name": str,
    },
)

GetPostAnswerDataLabelsItem = TypedDict(
    "GetPostAnswerDataLabelsItem",
    {
        "colour": str,
        "id": str,
        "name": str,
    },
)

GetPostAnswerDataTargetsItemAttemptsItem = TypedDict(
    "GetPostAnswerDataTargetsItemAttemptsItem",
    {
        "attempt_no": int,
        "effect": str,
        "error_class": str | None,
        "finished_at": str | None,
        "http_status": int | None,
        "started_at": str,
        "step": str,
    },
)

GetPostAnswerDataTargetsItemEvidenceItem = TypedDict(
    "GetPostAnswerDataTargetsItemEvidenceItem",
    {
        "kind": str,
        "level": str,
        "observed_at": str,
        "outcome_kind": str | None,
        "permalink": str | None,
    },
)

GetPostAnswerDataTargetsItemOperationResolutionsItem = TypedDict(
    "GetPostAnswerDataTargetsItemOperationResolutionsItem",
    {
        "kind": str,
        "step_up": bool,
    },
)

GetPostAnswerDataTargetsItemOperation = TypedDict(
    "GetPostAnswerDataTargetsItemOperation",
    {
        "already_published": bool,
        "effect": str,
        "id": str,
        "kind": str,
        "part_index": int,
        "reason_code": str | None,
        "resolutions": list[GetPostAnswerDataTargetsItemOperationResolutionsItem],
        "state": str,
    },
)

GetPostAnswerDataTargetsItemPartsItem = TypedDict(
    "GetPostAnswerDataTargetsItemPartsItem",
    {
        "part_index": int,
        "state": str,
    },
)

GetPostAnswerDataTargetsItemSent = TypedDict(
    "GetPostAnswerDataTargetsItemSent",
    {
        "settings": dict[str, object],
        "text": str,
    },
)

GetPostAnswerDataTargetsItem = TypedDict(
    "GetPostAnswerDataTargetsItem",
    {
        "actions": list[Literal["schedule", "publish_now", "unschedule", "cancel", "resolve", "edit", "delete", "duplicate"] | str],
        "attempts": NotRequired[list[GetPostAnswerDataTargetsItemAttemptsItem]],
        "channel_id": str,
        "channel_name": str | None,
        "confirming": bool,
        "confirms": bool,
        "copy_failed": NotRequired[bool],
        "due_at": str | None,
        "due_disambiguation": str | None,
        "due_tz": str | None,
        "evidence": NotRequired[list[GetPostAnswerDataTargetsItemEvidenceItem]],
        "hold_reason": str | None,
        "local_due": str | None,
        "locale": str | None,
        "operation": GetPostAnswerDataTargetsItemOperation | None,
        "parts": NotRequired[list[GetPostAnswerDataTargetsItemPartsItem]],
        "presence": str,
        "published_at": str | None,
        "schedule_state": str,
        "sent": GetPostAnswerDataTargetsItemSent | None,
        "settings": dict[str, object],
        "unscheduled_change": bool,
        "variant_id": str,
    },
)

GetPostAnswerDataVariantsItemAiAssisted = TypedDict(
    "GetPostAnswerDataVariantsItemAiAssisted",
    {
        "generation_ids": list[str],
        "level": Literal["some", "full"] | str,
    },
)

GetPostAnswerDataVariantsItemCardImage = TypedDict(
    "GetPostAnswerDataVariantsItemCardImage",
    {
        "media_id": str,
        "sha256": str,
    },
)

GetPostAnswerDataVariantsItemCard = TypedDict(
    "GetPostAnswerDataVariantsItemCard",
    {
        "description": str,
        "image": NotRequired[GetPostAnswerDataVariantsItemCardImage],
        "title": str,
        "uri": str,
    },
)

GetPostAnswerDataVariantsItemMediaItem = TypedDict(
    "GetPostAnswerDataVariantsItemMediaItem",
    {
        "alt_text": str | None,
        "crop": dict[str, object] | None,
        "media_id": str,
        "position": int,
    },
)

GetPostAnswerDataVariantsItemPartsItem = TypedDict(
    "GetPostAnswerDataVariantsItemPartsItem",
    {
        "kind": str,
        "text": str,
    },
)

GetPostAnswerDataVariantsItem = TypedDict(
    "GetPostAnswerDataVariantsItem",
    {
        "ai_assisted": NotRequired[GetPostAnswerDataVariantsItemAiAssisted],
        "card": NotRequired[GetPostAnswerDataVariantsItemCard],
        "channel_id": str,
        "id": str,
        "locale": str | None,
        "media": list[GetPostAnswerDataVariantsItemMediaItem],
        "parts": list[GetPostAnswerDataVariantsItemPartsItem],
        "post_type": str,
        "settings": dict[str, object],
        "text": str,
    },
)

GetPostAnswerData = TypedDict(
    "GetPostAnswerData",
    {
        "activity": GetPostAnswerDataActivity,
        "approval_asked": bool,
        "approval_covers": bool,
        "approval_reviewers": NotRequired[list[GetPostAnswerDataApprovalReviewersItem]],
        "author_id": str | None,
        "author_kind": str,
        "campaign": GetPostAnswerDataCampaign | None,
        "can_ask_approval": bool,
        "can_cancel_ask": bool,
        "created_at": str,
        "current_version_id": str,
        "first_confirmed": bool,
        "id": str,
        "labels": list[GetPostAnswerDataLabelsItem],
        "state": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
        "status": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
        "targets": list[GetPostAnswerDataTargetsItem],
        "updated_at": str,
        "variants": list[GetPostAnswerDataVariantsItem],
    },
)

GetPostAnswer = TypedDict(
    "GetPostAnswer",
    {
        "data": GetPostAnswerData,
    },
)

UpdatePostBodyDraftVariantsItemAiAssisted = TypedDict(
    "UpdatePostBodyDraftVariantsItemAiAssisted",
    {
        "generation_ids": list[str],
        "level": NotRequired[Literal["some", "full"]],
    },
)

UpdatePostBodyDraftVariantsItemCardImage = TypedDict(
    "UpdatePostBodyDraftVariantsItemCardImage",
    {
        "media_id": str,
        "sha256": str,
    },
)

UpdatePostBodyDraftVariantsItemCard = TypedDict(
    "UpdatePostBodyDraftVariantsItemCard",
    {
        "description": str,
        "image": NotRequired[UpdatePostBodyDraftVariantsItemCardImage],
        "title": str,
        "uri": str,
    },
)

UpdatePostBodyDraftVariantsItemMediaItem = TypedDict(
    "UpdatePostBodyDraftVariantsItemMediaItem",
    {
        "alt_text": NotRequired[str | None],
        "crop": dict[str, object] | None,
        "media_id": str,
    },
)

UpdatePostBodyDraftVariantsItemPartsItem = TypedDict(
    "UpdatePostBodyDraftVariantsItemPartsItem",
    {
        "kind": Literal["thread_reply", "first_comment"],
        "text": str,
    },
)

UpdatePostBodyDraftVariantsItem = TypedDict(
    "UpdatePostBodyDraftVariantsItem",
    {
        "ai_assisted": NotRequired[UpdatePostBodyDraftVariantsItemAiAssisted],
        "card": NotRequired[UpdatePostBodyDraftVariantsItemCard],
        "channel_id": str,
        "locale": str | None,
        "media": list[UpdatePostBodyDraftVariantsItemMediaItem],
        "parts": list[UpdatePostBodyDraftVariantsItemPartsItem],
        "post_type": Literal["text", "image", "multi_image", "video", "document", "article", "reel", "story", "event", "offer"],
        "settings": dict[str, object],
        "text": str,
    },
)

UpdatePostBodyDraft = TypedDict(
    "UpdatePostBodyDraft",
    {
        "variants": list[UpdatePostBodyDraftVariantsItem],
    },
)

UpdatePostBody = TypedDict(
    "UpdatePostBody",
    {
        "draft": UpdatePostBodyDraft,
    },
)

UpdatePostAnswerData = TypedDict(
    "UpdatePostAnswerData",
    {
        "id": str,
        "pending_changes": list[str],
        "version_id": str,
    },
)

UpdatePostAnswer = TypedDict(
    "UpdatePostAnswer",
    {
        "data": UpdatePostAnswerData,
    },
)

EditPublishedPostBodyDraftVariantsItemAiAssisted = TypedDict(
    "EditPublishedPostBodyDraftVariantsItemAiAssisted",
    {
        "generation_ids": list[str],
        "level": NotRequired[Literal["some", "full"]],
    },
)

EditPublishedPostBodyDraftVariantsItemCardImage = TypedDict(
    "EditPublishedPostBodyDraftVariantsItemCardImage",
    {
        "media_id": str,
        "sha256": str,
    },
)

EditPublishedPostBodyDraftVariantsItemCard = TypedDict(
    "EditPublishedPostBodyDraftVariantsItemCard",
    {
        "description": str,
        "image": NotRequired[EditPublishedPostBodyDraftVariantsItemCardImage],
        "title": str,
        "uri": str,
    },
)

EditPublishedPostBodyDraftVariantsItemMediaItem = TypedDict(
    "EditPublishedPostBodyDraftVariantsItemMediaItem",
    {
        "alt_text": NotRequired[str | None],
        "crop": dict[str, object] | None,
        "media_id": str,
    },
)

EditPublishedPostBodyDraftVariantsItemPartsItem = TypedDict(
    "EditPublishedPostBodyDraftVariantsItemPartsItem",
    {
        "kind": Literal["thread_reply", "first_comment"],
        "text": str,
    },
)

EditPublishedPostBodyDraftVariantsItem = TypedDict(
    "EditPublishedPostBodyDraftVariantsItem",
    {
        "ai_assisted": NotRequired[EditPublishedPostBodyDraftVariantsItemAiAssisted],
        "card": NotRequired[EditPublishedPostBodyDraftVariantsItemCard],
        "channel_id": str,
        "locale": str | None,
        "media": list[EditPublishedPostBodyDraftVariantsItemMediaItem],
        "parts": list[EditPublishedPostBodyDraftVariantsItemPartsItem],
        "post_type": Literal["text", "image", "multi_image", "video", "document", "article", "reel", "story", "event", "offer"],
        "settings": dict[str, object],
        "text": str,
    },
)

EditPublishedPostBodyDraft = TypedDict(
    "EditPublishedPostBodyDraft",
    {
        "variants": list[EditPublishedPostBodyDraftVariantsItem],
    },
)

EditPublishedPostBody = TypedDict(
    "EditPublishedPostBody",
    {
        "draft": EditPublishedPostBodyDraft,
    },
)

EditPublishedPostAnswerData = TypedDict(
    "EditPublishedPostAnswerData",
    {
        "id": str,
        "operation_ids": list[str],
        "outcome": Literal["ok", "needs_approval"] | str,
        "request_id": str | None,
        "version_id": str,
    },
)

EditPublishedPostAnswer = TypedDict(
    "EditPublishedPostAnswer",
    {
        "data": EditPublishedPostAnswerData,
    },
)

PublishPostBody = TypedDict(
    "PublishPostBody",
    {
        "require_approval": NotRequired[bool],
        "variant_ids": NotRequired[list[str]],
    },
)

PublishPostAnswerDataWarningsItem = TypedDict(
    "PublishPostAnswerDataWarningsItem",
    {
        "count": int,
        "reason": Literal["shortener_failed"] | str,
        "variant": str,
    },
)

PublishPostAnswerData = TypedDict(
    "PublishPostAnswerData",
    {
        "outcome": Literal["scheduled", "needs_approval"] | str,
        "post_id": str,
        "request_id": str | None,
        "state": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
        "variant_ids": list[str],
        "warnings": NotRequired[list[PublishPostAnswerDataWarningsItem]],
    },
)

PublishPostAnswer = TypedDict(
    "PublishPostAnswer",
    {
        "data": PublishPostAnswerData,
    },
)

QueuePostBody = TypedDict(
    "QueuePostBody",
    {
        "due_tz": NotRequired[str],
        "fold": NotRequired[Literal["earlier", "later"]],
        "local_due": NotRequired[str],
        "queue_id": NotRequired[str],
        "require_approval": NotRequired[bool],
        "slot_at": NotRequired[str],
        "variant_ids": NotRequired[list[str]],
    },
)

QueuePostAnswerDataWarningsItem = TypedDict(
    "QueuePostAnswerDataWarningsItem",
    {
        "count": int,
        "reason": Literal["shortener_failed"] | str,
        "variant": str,
    },
)

QueuePostAnswerData = TypedDict(
    "QueuePostAnswerData",
    {
        "due_at": str | None,
        "outcome": Literal["scheduled", "needs_approval"] | str,
        "post_id": str,
        "queue_id": str,
        "slot_at": str | None,
        "variant_ids": list[str],
        "warnings": NotRequired[list[QueuePostAnswerDataWarningsItem]],
    },
)

QueuePostAnswer = TypedDict(
    "QueuePostAnswer",
    {
        "data": QueuePostAnswerData,
    },
)

ResumeThreadBody = TypedDict(
    "ResumeThreadBody",
    {
        "channel_id": str,
        "variant_id": NotRequired[str],
    },
)

ResumeThreadAnswerDataVariantsItem = TypedDict(
    "ResumeThreadAnswerDataVariantsItem",
    {
        "locale": str | None,
        "next_part_index": int,
        "variant_id": str,
    },
)

ResumeThreadAnswerData = TypedDict(
    "ResumeThreadAnswerData",
    {
        "outcome": Literal["resumed"] | str,
        "post_id": str,
        "state": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
        "variants": list[ResumeThreadAnswerDataVariantsItem],
    },
)

ResumeThreadAnswer = TypedDict(
    "ResumeThreadAnswer",
    {
        "data": ResumeThreadAnswerData,
    },
)

SchedulePostBody = TypedDict(
    "SchedulePostBody",
    {
        "due_tz": NotRequired[str],
        "fold": NotRequired[Literal["earlier", "later"]],
        "local_due": str,
        "require_approval": NotRequired[bool],
        "variant_ids": NotRequired[list[str]],
    },
)

SchedulePostAnswerDataWarningsItem = TypedDict(
    "SchedulePostAnswerDataWarningsItem",
    {
        "count": int,
        "reason": Literal["shortener_failed"] | str,
        "variant": str,
    },
)

SchedulePostAnswerData = TypedDict(
    "SchedulePostAnswerData",
    {
        "due_at": str,
        "due_disambiguation": Literal["earlier", "later"] | str | None,
        "due_tz": str,
        "local_due": str,
        "outcome": Literal["scheduled", "needs_approval"] | str,
        "post_id": str,
        "request_id": str | None,
        "state": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
        "variant_ids": list[str],
        "warnings": NotRequired[list[SchedulePostAnswerDataWarningsItem]],
    },
)

SchedulePostAnswer = TypedDict(
    "SchedulePostAnswer",
    {
        "data": SchedulePostAnswerData,
    },
)

UnschedulePostBody = TypedDict(
    "UnschedulePostBody",
    {
        "variant_ids": NotRequired[list[str]],
    },
)

UnschedulePostAnswerData = TypedDict(
    "UnschedulePostAnswerData",
    {
        "post_id": str,
        "state": Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | str,
        "variant_ids": list[str],
    },
)

UnschedulePostAnswer = TypedDict(
    "UnschedulePostAnswer",
    {
        "data": UnschedulePostAnswerData,
    },
)

ArrangeQueueBodyMovesItem = TypedDict(
    "ArrangeQueueBodyMovesItem",
    {
        "post_id": str,
        "slot_at": str,
    },
)

ArrangeQueueBody = TypedDict(
    "ArrangeQueueBody",
    {
        "confirm_approval_reset": NotRequired[bool],
        "moves": list[ArrangeQueueBodyMovesItem],
        "version": int,
    },
)

ArrangeQueueAnswerDataMovedItem = TypedDict(
    "ArrangeQueueAnswerDataMovedItem",
    {
        "outcome": str,
        "post_id": str,
        "slot_at": str,
    },
)

ArrangeQueueAnswerData = TypedDict(
    "ArrangeQueueAnswerData",
    {
        "moved": list[ArrangeQueueAnswerDataMovedItem],
        "version": NotRequired[int],
    },
)

ArrangeQueueAnswer = TypedDict(
    "ArrangeQueueAnswer",
    {
        "data": ArrangeQueueAnswerData,
    },
)

ListRequestsAnswerDataItemDeprecation = TypedDict(
    "ListRequestsAnswerDataItemDeprecation",
    {
        "replacement": str,
        "sunset": str,
    },
)

ListRequestsAnswerDataItemPrincipal = TypedDict(
    "ListRequestsAnswerDataItemPrincipal",
    {
        "id": str,
        "kind": Literal["api_key", "app", "removed"] | str,
        "name": str | None,
    },
)

ListRequestsAnswerDataItem = TypedDict(
    "ListRequestsAnswerDataItem",
    {
        "at": str,
        "deprecation": NotRequired[ListRequestsAnswerDataItemDeprecation],
        "duration_ms": int,
        "method": str,
        "principal": ListRequestsAnswerDataItemPrincipal,
        "request_id": str,
        "route": str,
        "status": int,
        "tool": str | None,
    },
)

ListRequestsAnswerMeta = TypedDict(
    "ListRequestsAnswerMeta",
    {
        "next_cursor": str | None,
    },
)

ListRequestsAnswer = TypedDict(
    "ListRequestsAnswer",
    {
        "data": list[ListRequestsAnswerDataItem],
        "meta": ListRequestsAnswerMeta,
    },
)

ListWebhookEndpointsAnswerDataItemLastResponse = TypedDict(
    "ListWebhookEndpointsAnswerDataItemLastResponse",
    {
        "at": str,
        "class": str,
        "status": int | None,
    },
)

ListWebhookEndpointsAnswerDataItem = TypedDict(
    "ListWebhookEndpointsAnswerDataItem",
    {
        "consecutive_failures": int,
        "created_at": str,
        "event_types": list[str],
        "id": str,
        "last_response": ListWebhookEndpointsAnswerDataItemLastResponse | None,
        "overlap_until": str | None,
        "status": Literal["active", "disabled_failures", "disabled_by_user"] | str,
        "updated_at": str,
        "url": str,
        "version": int,
    },
)

ListWebhookEndpointsAnswerMeta = TypedDict(
    "ListWebhookEndpointsAnswerMeta",
    {
        "next_cursor": str | None,
    },
)

ListWebhookEndpointsAnswer = TypedDict(
    "ListWebhookEndpointsAnswer",
    {
        "data": list[ListWebhookEndpointsAnswerDataItem],
        "meta": ListWebhookEndpointsAnswerMeta,
    },
)

CreateWebhookEndpointBody = TypedDict(
    "CreateWebhookEndpointBody",
    {
        "event_types": list[Literal["operation.published", "operation.failed", "operation.cancelled", "operation.missed", "operation.superseded_after_unknown_outcome", "operation.needs_human", "operation.unknown_external_state", "operation.unverified", "approval.requested", "approval.decided", "post.created", "post.scheduled", "post.partially_published", "post.edit_published", "post.edit_failed", "post.deleted", "post.delete_failed", "channel.connected", "channel.updated", "channel.disconnected", "channel.needs_reconnect"]],
        "url": str,
    },
)

CreateWebhookEndpointAnswerDataLastResponse = TypedDict(
    "CreateWebhookEndpointAnswerDataLastResponse",
    {
        "at": str,
        "class": str,
        "status": int | None,
    },
)

CreateWebhookEndpointAnswerData = TypedDict(
    "CreateWebhookEndpointAnswerData",
    {
        "consecutive_failures": NotRequired[int],
        "created_at": NotRequired[str],
        "event_types": NotRequired[list[str]],
        "id": str,
        "last_response": NotRequired[CreateWebhookEndpointAnswerDataLastResponse | None],
        "notes": NotRequired[list[str]],
        "overlap_until": NotRequired[str | None],
        "secret": NotRequired[str],
        "status": NotRequired[Literal["active", "disabled_failures", "disabled_by_user"] | str],
        "updated_at": NotRequired[str],
        "url": NotRequired[str],
        "version": int,
    },
)

CreateWebhookEndpointAnswer = TypedDict(
    "CreateWebhookEndpointAnswer",
    {
        "data": CreateWebhookEndpointAnswerData,
    },
)

DeleteWebhookEndpointAnswerData = TypedDict(
    "DeleteWebhookEndpointAnswerData",
    {
        "id": str,
    },
)

DeleteWebhookEndpointAnswer = TypedDict(
    "DeleteWebhookEndpointAnswer",
    {
        "data": DeleteWebhookEndpointAnswerData,
    },
)

GetWebhookEndpointAnswerDataLastResponse = TypedDict(
    "GetWebhookEndpointAnswerDataLastResponse",
    {
        "at": str,
        "class": str,
        "status": int | None,
    },
)

GetWebhookEndpointAnswerData = TypedDict(
    "GetWebhookEndpointAnswerData",
    {
        "consecutive_failures": int,
        "created_at": str,
        "event_types": list[str],
        "id": str,
        "last_response": GetWebhookEndpointAnswerDataLastResponse | None,
        "overlap_until": str | None,
        "status": Literal["active", "disabled_failures", "disabled_by_user"] | str,
        "updated_at": str,
        "url": str,
        "version": int,
    },
)

GetWebhookEndpointAnswer = TypedDict(
    "GetWebhookEndpointAnswer",
    {
        "data": GetWebhookEndpointAnswerData,
    },
)

UpdateWebhookEndpointBody = TypedDict(
    "UpdateWebhookEndpointBody",
    {
        "enabled": NotRequired[bool],
        "event_types": NotRequired[list[Literal["operation.published", "operation.failed", "operation.cancelled", "operation.missed", "operation.superseded_after_unknown_outcome", "operation.needs_human", "operation.unknown_external_state", "operation.unverified", "approval.requested", "approval.decided", "post.created", "post.scheduled", "post.partially_published", "post.edit_published", "post.edit_failed", "post.deleted", "post.delete_failed", "channel.connected", "channel.updated", "channel.disconnected", "channel.needs_reconnect"]]],
        "url": NotRequired[str],
    },
)

UpdateWebhookEndpointAnswerDataLastResponse = TypedDict(
    "UpdateWebhookEndpointAnswerDataLastResponse",
    {
        "at": str,
        "class": str,
        "status": int | None,
    },
)

UpdateWebhookEndpointAnswerData = TypedDict(
    "UpdateWebhookEndpointAnswerData",
    {
        "consecutive_failures": NotRequired[int],
        "created_at": NotRequired[str],
        "event_types": NotRequired[list[str]],
        "id": str,
        "last_response": NotRequired[UpdateWebhookEndpointAnswerDataLastResponse | None],
        "notes": NotRequired[list[str]],
        "overlap_until": NotRequired[str | None],
        "secret": NotRequired[str],
        "status": NotRequired[Literal["active", "disabled_failures", "disabled_by_user"] | str],
        "updated_at": NotRequired[str],
        "url": NotRequired[str],
        "version": int,
    },
)

UpdateWebhookEndpointAnswer = TypedDict(
    "UpdateWebhookEndpointAnswer",
    {
        "data": UpdateWebhookEndpointAnswerData,
    },
)

ListWebhookDeliveriesAnswerDataItem = TypedDict(
    "ListWebhookDeliveriesAnswerDataItem",
    {
        "attempt": int,
        "attempted_at": str | None,
        "class": str | None,
        "duration_ms": int | None,
        "event_id": str,
        "event_type": str,
        "excerpt": str,
        "id": str,
        "next_attempt_at": str | None,
        "response_status": int | None,
        "sequence": int,
        "status": Literal["pending", "delivered", "failed", "cancelled"] | str,
    },
)

ListWebhookDeliveriesAnswerMeta = TypedDict(
    "ListWebhookDeliveriesAnswerMeta",
    {
        "next_cursor": str | None,
    },
)

ListWebhookDeliveriesAnswer = TypedDict(
    "ListWebhookDeliveriesAnswer",
    {
        "data": list[ListWebhookDeliveriesAnswerDataItem],
        "meta": ListWebhookDeliveriesAnswerMeta,
    },
)

RedeliverWebhookBody = TypedDict("RedeliverWebhookBody", {})

RedeliverWebhookAnswerData = TypedDict(
    "RedeliverWebhookAnswerData",
    {
        "attempt": int,
        "attempted_at": str | None,
        "class": str | None,
        "duration_ms": int | None,
        "event_id": str,
        "event_type": str,
        "excerpt": str,
        "id": str,
        "next_attempt_at": str | None,
        "response_status": int | None,
        "sequence": int,
        "status": Literal["pending", "delivered", "failed", "cancelled"] | str,
    },
)

RedeliverWebhookAnswer = TypedDict(
    "RedeliverWebhookAnswer",
    {
        "data": RedeliverWebhookAnswerData,
    },
)

RotateWebhookSecretBody = TypedDict("RotateWebhookSecretBody", {})

RotateWebhookSecretAnswerDataLastResponse = TypedDict(
    "RotateWebhookSecretAnswerDataLastResponse",
    {
        "at": str,
        "class": str,
        "status": int | None,
    },
)

RotateWebhookSecretAnswerData = TypedDict(
    "RotateWebhookSecretAnswerData",
    {
        "consecutive_failures": NotRequired[int],
        "created_at": NotRequired[str],
        "event_types": NotRequired[list[str]],
        "id": str,
        "last_response": NotRequired[RotateWebhookSecretAnswerDataLastResponse | None],
        "notes": NotRequired[list[str]],
        "overlap_until": NotRequired[str | None],
        "secret": NotRequired[str],
        "status": NotRequired[Literal["active", "disabled_failures", "disabled_by_user"] | str],
        "updated_at": NotRequired[str],
        "url": NotRequired[str],
        "version": int,
    },
)

RotateWebhookSecretAnswer = TypedDict(
    "RotateWebhookSecretAnswer",
    {
        "data": RotateWebhookSecretAnswerData,
    },
)

TestWebhookEndpointBody = TypedDict("TestWebhookEndpointBody", {})

TestWebhookEndpointAnswerDataOutcome = TypedDict(
    "TestWebhookEndpointAnswerDataOutcome",
    {
        "class": str,
        "excerpt": str,
        "location_host": NotRequired[str],
        "status": NotRequired[int],
    },
)

TestWebhookEndpointAnswerData = TypedDict(
    "TestWebhookEndpointAnswerData",
    {
        "outcome": TestWebhookEndpointAnswerDataOutcome,
    },
)

TestWebhookEndpointAnswer = TypedDict(
    "TestWebhookEndpointAnswer",
    {
        "data": TestWebhookEndpointAnswerData,
    },
)

ListWebhookEventTypesAnswerDataItem = TypedDict(
    "ListWebhookEventTypesAnswerDataItem",
    {
        "group": str,
        "name": str,
        "version": int,
    },
)

ListWebhookEventTypesAnswerMeta = TypedDict(
    "ListWebhookEventTypesAnswerMeta",
    {
        "next_cursor": str | None,
    },
)

ListWebhookEventTypesAnswer = TypedDict(
    "ListWebhookEventTypesAnswer",
    {
        "data": list[ListWebhookEventTypesAnswerDataItem],
        "meta": ListWebhookEventTypesAnswerMeta,
    },
)



class Operations:
    """One method for each operation of the public API; a subclass says how a call is sent."""

    def _call(
        self,
        method: str,
        path: str,
        path_values: dict[str, object],
        query: dict[str, object],
        *,
        if_match: object = ...,
        body: object = ...,
        keyed: bool = False,
        idempotency_key: str | None = None,
        timeout: float | None = None,
        own_limit: float | None = None,
    ) -> object:
        raise NotImplementedError

    def get_me(
        self,
        *,
        timeout: float | None = None,
    ) -> GetMeAnswer:
        return cast("GetMeAnswer", self._call(
            "GET",
            "/api/v1/me",
            {},
            {},
            timeout=timeout,
        ))

    def get_agent_budget(
        self,
        *,
        workspace_id: str,
        timeout: float | None = None,
    ) -> GetAgentBudgetAnswer:
        return cast("GetAgentBudgetAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/agent-budget",
            {"workspace_id": workspace_id},
            {},
            timeout=timeout,
        ))

    def decide_approval_request(
        self,
        *,
        workspace_id: str,
        request_id: str,
        body: DecideApprovalRequestBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> DecideApprovalRequestAnswer:
        return cast("DecideApprovalRequestAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/approval-requests/{request_id}/decide",
            {"workspace_id": workspace_id, "request_id": request_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def list_channels(
        self,
        *,
        workspace_id: str,
        cursor: str | None = None,
        limit: int | None = None,
        timeout: float | None = None,
    ) -> ListChannelsAnswer:
        return cast("ListChannelsAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/channels",
            {"workspace_id": workspace_id},
            {"cursor": cursor, "limit": limit},
            timeout=timeout,
        ))

    def get_channel(
        self,
        *,
        workspace_id: str,
        channel_id: str,
        timeout: float | None = None,
    ) -> GetChannelAnswer:
        return cast("GetChannelAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/channels/{channel_id}",
            {"workspace_id": workspace_id, "channel_id": channel_id},
            {},
            timeout=timeout,
        ))

    def update_channel(
        self,
        *,
        workspace_id: str,
        channel_id: str,
        body: UpdateChannelBody,
        timeout: float | None = None,
    ) -> UpdateChannelAnswer:
        return cast("UpdateChannelAnswer", self._call(
            "PATCH",
            "/api/v1/workspaces/{workspace_id}/channels/{channel_id}",
            {"workspace_id": workspace_id, "channel_id": channel_id},
            {},
            body=body,
            timeout=timeout,
        ))

    def read_link_card(
        self,
        *,
        workspace_id: str,
        body: ReadLinkCardBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> ReadLinkCardAnswer:
        return cast("ReadLinkCardAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/link-card",
            {"workspace_id": workspace_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def create_media(
        self,
        *,
        workspace_id: str,
        body: CreateMediaBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> CreateMediaAnswer:
        return cast("CreateMediaAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/media",
            {"workspace_id": workspace_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def import_media(
        self,
        *,
        workspace_id: str,
        body: ImportMediaBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> ImportMediaAnswer:
        return cast("ImportMediaAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/media/import",
            {"workspace_id": workspace_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
            own_limit=90,
        ))

    def get_media(
        self,
        *,
        workspace_id: str,
        media_id: str,
        timeout: float | None = None,
    ) -> GetMediaAnswer:
        return cast("GetMediaAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/media/{media_id}",
            {"workspace_id": workspace_id, "media_id": media_id},
            {},
            timeout=timeout,
        ))

    def complete_media(
        self,
        *,
        workspace_id: str,
        media_id: str,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> CompleteMediaAnswer:
        return cast("CompleteMediaAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/media/{media_id}/complete",
            {"workspace_id": workspace_id, "media_id": media_id},
            {},
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def list_media_parts(
        self,
        *,
        workspace_id: str,
        media_id: str,
        timeout: float | None = None,
    ) -> ListMediaPartsAnswer:
        return cast("ListMediaPartsAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/media/{media_id}/parts",
            {"workspace_id": workspace_id, "media_id": media_id},
            {},
            timeout=timeout,
        ))

    def create_media_part_urls(
        self,
        *,
        workspace_id: str,
        media_id: str,
        body: CreateMediaPartUrlsBody,
        timeout: float | None = None,
    ) -> CreateMediaPartUrlsAnswer:
        return cast("CreateMediaPartUrlsAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/media/{media_id}/parts",
            {"workspace_id": workspace_id, "media_id": media_id},
            {},
            body=body,
            timeout=timeout,
        ))

    def bulk_delete_posts(
        self,
        *,
        workspace_id: str,
        body: BulkDeletePostsBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> BulkDeletePostsAnswer:
        return cast("BulkDeletePostsAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/post-bulk/delete",
            {"workspace_id": workspace_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def bulk_label_posts(
        self,
        *,
        workspace_id: str,
        body: BulkLabelPostsBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> BulkLabelPostsAnswer:
        return cast("BulkLabelPostsAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/post-bulk/label",
            {"workspace_id": workspace_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def bulk_reschedule_posts(
        self,
        *,
        workspace_id: str,
        body: BulkReschedulePostsBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> BulkReschedulePostsAnswer:
        return cast("BulkReschedulePostsAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/post-bulk/reschedule",
            {"workspace_id": workspace_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def list_posts(
        self,
        *,
        workspace_id: str,
        cursor: str | None = None,
        limit: int | None = None,
        status: Literal["draft", "in_review", "changes_requested", "approved", "scheduled", "publishing", "published", "partially_published", "needs_attention", "failed", "missed", "archived"] | None = None,
        labels: str | None = None,
        campaigns: str | None = None,
        q: str | None = None,
        changed_since: str | None = None,
        timeout: float | None = None,
    ) -> ListPostsAnswer:
        return cast("ListPostsAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/posts",
            {"workspace_id": workspace_id},
            {"cursor": cursor, "limit": limit, "status": status, "labels": labels, "campaigns": campaigns, "q": q, "changed_since": changed_since},
            timeout=timeout,
        ))

    def create_post(
        self,
        *,
        workspace_id: str,
        body: CreatePostBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> CreatePostAnswer:
        return cast("CreatePostAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/posts",
            {"workspace_id": workspace_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def validate_post(
        self,
        *,
        workspace_id: str,
        body: ValidatePostBody,
        timeout: float | None = None,
    ) -> ValidatePostAnswer:
        return cast("ValidatePostAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/posts/validate",
            {"workspace_id": workspace_id},
            {},
            body=body,
            timeout=timeout,
        ))

    def delete_post(
        self,
        *,
        workspace_id: str,
        post_id: str,
        if_match: str | int,
        body: DeletePostBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> DeletePostAnswer | None:
        return cast("DeletePostAnswer | None", self._call(
            "DELETE",
            "/api/v1/workspaces/{workspace_id}/posts/{post_id}",
            {"workspace_id": workspace_id, "post_id": post_id},
            {},
            if_match=if_match,
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def get_post(
        self,
        *,
        workspace_id: str,
        post_id: str,
        timeout: float | None = None,
    ) -> GetPostAnswer:
        return cast("GetPostAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/posts/{post_id}",
            {"workspace_id": workspace_id, "post_id": post_id},
            {},
            timeout=timeout,
        ))

    def update_post(
        self,
        *,
        workspace_id: str,
        post_id: str,
        if_match: str | int,
        body: UpdatePostBody,
        timeout: float | None = None,
    ) -> UpdatePostAnswer:
        return cast("UpdatePostAnswer", self._call(
            "PATCH",
            "/api/v1/workspaces/{workspace_id}/posts/{post_id}",
            {"workspace_id": workspace_id, "post_id": post_id},
            {},
            if_match=if_match,
            body=body,
            timeout=timeout,
        ))

    def edit_published_post(
        self,
        *,
        workspace_id: str,
        post_id: str,
        if_match: str | int,
        body: EditPublishedPostBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> EditPublishedPostAnswer:
        return cast("EditPublishedPostAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/posts/{post_id}/edit",
            {"workspace_id": workspace_id, "post_id": post_id},
            {},
            if_match=if_match,
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def publish_post(
        self,
        *,
        workspace_id: str,
        post_id: str,
        if_match: str | int | None = None,
        body: PublishPostBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> PublishPostAnswer:
        return cast("PublishPostAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/posts/{post_id}/publish",
            {"workspace_id": workspace_id, "post_id": post_id},
            {},
            if_match=... if if_match is None else if_match,
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def queue_post(
        self,
        *,
        workspace_id: str,
        post_id: str,
        if_match: str | int | None = None,
        body: QueuePostBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> QueuePostAnswer:
        return cast("QueuePostAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/posts/{post_id}/queue",
            {"workspace_id": workspace_id, "post_id": post_id},
            {},
            if_match=... if if_match is None else if_match,
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def resume_thread(
        self,
        *,
        workspace_id: str,
        post_id: str,
        body: ResumeThreadBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> ResumeThreadAnswer:
        return cast("ResumeThreadAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/posts/{post_id}/resume",
            {"workspace_id": workspace_id, "post_id": post_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def schedule_post(
        self,
        *,
        workspace_id: str,
        post_id: str,
        if_match: str | int | None = None,
        body: SchedulePostBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> SchedulePostAnswer:
        return cast("SchedulePostAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/posts/{post_id}/schedule",
            {"workspace_id": workspace_id, "post_id": post_id},
            {},
            if_match=... if if_match is None else if_match,
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def unschedule_post(
        self,
        *,
        workspace_id: str,
        post_id: str,
        body: UnschedulePostBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> UnschedulePostAnswer:
        return cast("UnschedulePostAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/posts/{post_id}/unschedule",
            {"workspace_id": workspace_id, "post_id": post_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def arrange_queue(
        self,
        *,
        workspace_id: str,
        queue_id: str,
        body: ArrangeQueueBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> ArrangeQueueAnswer:
        return cast("ArrangeQueueAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/queues/{queue_id}/arrange",
            {"workspace_id": workspace_id, "queue_id": queue_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def list_requests(
        self,
        *,
        workspace_id: str,
        cursor: str | None = None,
        limit: int | None = None,
        principal: str | None = None,
        status: Literal["success", "4xx", "5xx"] | None = None,
        timeout: float | None = None,
    ) -> ListRequestsAnswer:
        return cast("ListRequestsAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/request-log",
            {"workspace_id": workspace_id},
            {"cursor": cursor, "limit": limit, "principal": principal, "status": status},
            timeout=timeout,
        ))

    def list_webhook_endpoints(
        self,
        *,
        workspace_id: str,
        cursor: str | None = None,
        limit: int | None = None,
        timeout: float | None = None,
    ) -> ListWebhookEndpointsAnswer:
        return cast("ListWebhookEndpointsAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/webhook-endpoints",
            {"workspace_id": workspace_id},
            {"cursor": cursor, "limit": limit},
            timeout=timeout,
        ))

    def create_webhook_endpoint(
        self,
        *,
        workspace_id: str,
        body: CreateWebhookEndpointBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> CreateWebhookEndpointAnswer:
        return cast("CreateWebhookEndpointAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/webhook-endpoints",
            {"workspace_id": workspace_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def delete_webhook_endpoint(
        self,
        *,
        workspace_id: str,
        id: str,
        if_match: str | int,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> DeleteWebhookEndpointAnswer:
        return cast("DeleteWebhookEndpointAnswer", self._call(
            "DELETE",
            "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}",
            {"workspace_id": workspace_id, "id": id},
            {},
            if_match=if_match,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def get_webhook_endpoint(
        self,
        *,
        workspace_id: str,
        id: str,
        timeout: float | None = None,
    ) -> GetWebhookEndpointAnswer:
        return cast("GetWebhookEndpointAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}",
            {"workspace_id": workspace_id, "id": id},
            {},
            timeout=timeout,
        ))

    def update_webhook_endpoint(
        self,
        *,
        workspace_id: str,
        id: str,
        if_match: str | int,
        body: UpdateWebhookEndpointBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> UpdateWebhookEndpointAnswer:
        return cast("UpdateWebhookEndpointAnswer", self._call(
            "PATCH",
            "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}",
            {"workspace_id": workspace_id, "id": id},
            {},
            if_match=if_match,
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def list_webhook_deliveries(
        self,
        *,
        workspace_id: str,
        id: str,
        cursor: str | None = None,
        limit: int | None = None,
        timeout: float | None = None,
    ) -> ListWebhookDeliveriesAnswer:
        return cast("ListWebhookDeliveriesAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}/deliveries",
            {"workspace_id": workspace_id, "id": id},
            {"cursor": cursor, "limit": limit},
            timeout=timeout,
        ))

    def redeliver_webhook(
        self,
        *,
        workspace_id: str,
        id: str,
        delivery_id: str,
        body: RedeliverWebhookBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> RedeliverWebhookAnswer:
        return cast("RedeliverWebhookAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}/deliveries/{delivery_id}/redeliver",
            {"workspace_id": workspace_id, "id": id, "delivery_id": delivery_id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def rotate_webhook_secret(
        self,
        *,
        workspace_id: str,
        id: str,
        body: RotateWebhookSecretBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> RotateWebhookSecretAnswer:
        return cast("RotateWebhookSecretAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}/rotate-secret",
            {"workspace_id": workspace_id, "id": id},
            {},
            body=body,
            keyed=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        ))

    def test_webhook_endpoint(
        self,
        *,
        workspace_id: str,
        id: str,
        body: TestWebhookEndpointBody,
        timeout: float | None = None,
    ) -> TestWebhookEndpointAnswer:
        return cast("TestWebhookEndpointAnswer", self._call(
            "POST",
            "/api/v1/workspaces/{workspace_id}/webhook-endpoints/{id}/test",
            {"workspace_id": workspace_id, "id": id},
            {},
            body=body,
            timeout=timeout,
        ))

    def list_webhook_event_types(
        self,
        *,
        workspace_id: str,
        cursor: str | None = None,
        limit: int | None = None,
        timeout: float | None = None,
    ) -> ListWebhookEventTypesAnswer:
        return cast("ListWebhookEventTypesAnswer", self._call(
            "GET",
            "/api/v1/workspaces/{workspace_id}/webhook-event-types",
            {"workspace_id": workspace_id},
            {"cursor": cursor, "limit": limit},
            timeout=timeout,
        ))
