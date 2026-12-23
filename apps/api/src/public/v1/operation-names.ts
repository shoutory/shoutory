// The `operationId` of every public route. The SDKs take their method names from these, so a changed name breaks
// their callers: it is a major release of both.
const WORKSPACE = "/api/v1/workspaces/{workspace_id}";
const POSTS = `${WORKSPACE}/posts`;
const MEDIA = `${WORKSPACE}/media`;
const HOOKS = `${WORKSPACE}/webhook-endpoints`;

export const OPERATION_NAMES: ReadonlyMap<string, string> = new Map([
  ["get /api/v1/me", "getMe"],
  [`get ${WORKSPACE}/agent-budget`, "getAgentBudget"],
  [`post ${WORKSPACE}/approval-requests/{request_id}/decide`, "decideApprovalRequest"],
  [`get ${WORKSPACE}/request-log`, "listRequests"],
  [`get ${WORKSPACE}/channels`, "listChannels"],
  [`get ${WORKSPACE}/channels/{channel_id}`, "getChannel"],
  [`patch ${WORKSPACE}/channels/{channel_id}`, "updateChannel"],
  [`post ${WORKSPACE}/link-card`, "readLinkCard"],
  [`post ${MEDIA}`, "createMedia"],
  [`post ${MEDIA}/import`, "importMedia"],
  [`get ${MEDIA}/{media_id}`, "getMedia"],
  [`post ${MEDIA}/{media_id}/complete`, "completeMedia"],
  [`put ${MEDIA}/{media_id}/original`, "uploadMediaOriginal"],
  [`get ${MEDIA}/{media_id}/parts`, "listMediaParts"],
  [`post ${MEDIA}/{media_id}/parts`, "createMediaPartUrls"],
  [`put ${MEDIA}/{media_id}/parts/{number}`, "uploadMediaPart"],
  [`get ${POSTS}`, "listPosts"],
  [`post ${POSTS}`, "createPost"],
  [`post ${POSTS}/validate`, "validatePost"],
  [`get ${POSTS}/{post_id}`, "getPost"],
  [`patch ${POSTS}/{post_id}`, "updatePost"],
  [`delete ${POSTS}/{post_id}`, "deletePost"],
  [`post ${POSTS}/{post_id}/publish`, "publishPost"],
  [`post ${POSTS}/{post_id}/edit`, "editPublishedPost"],
  [`post ${POSTS}/{post_id}/schedule`, "schedulePost"],
  [`post ${POSTS}/{post_id}/unschedule`, "unschedulePost"],
  [`post ${POSTS}/{post_id}/resume`, "resumeThread"],
  [`get ${HOOKS}`, "listWebhookEndpoints"],
  [`post ${HOOKS}`, "createWebhookEndpoint"],
  [`get ${HOOKS}/{id}`, "getWebhookEndpoint"],
  [`patch ${HOOKS}/{id}`, "updateWebhookEndpoint"],
  [`delete ${HOOKS}/{id}`, "deleteWebhookEndpoint"],
  [`get ${HOOKS}/{id}/deliveries`, "listWebhookDeliveries"],
  [`post ${HOOKS}/{id}/deliveries/{delivery_id}/redeliver`, "redeliverWebhook"],
  [`post ${HOOKS}/{id}/rotate-secret`, "rotateWebhookSecret"],
  [`post ${HOOKS}/{id}/test`, "testWebhookEndpoint"],
  [`get ${WORKSPACE}/webhook-event-types`, "listWebhookEventTypes"],
]);
