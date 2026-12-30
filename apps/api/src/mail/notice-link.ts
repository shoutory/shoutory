import { z } from "zod";

// A request is linked where a decision is asked; every other mail about a post links the post.
const ASKS_A_DECISION = new Set([
  "approval_requested",
  "agent_budget_request",
  "approval_progress",
  "approval_reminder",
]);
// A feed and a chat target have no page of their own, so the page that lists them is linked.
const LISTS: Readonly<Record<string, string>> = {
  feed_failing: "rss",
  target_failing: "settings/notifications",
  ai_key_failing: "settings/agents#ai-keys",
};
const id = z.uuid().optional();
const ids = z.object({
  request_id: id,
  post_id: id,
  channel_id: id,
  endpoint_id: id,
});

/** The page under a workspace that a notice mail links; none for a row that carries no id for it. */
export function noticePage(template: string, vars: unknown): string | undefined {
  if (Object.hasOwn(LISTS, template)) return LISTS[template];
  const found = ids.safeParse(vars).data ?? {};
  if (ASKS_A_DECISION.has(template) && found.request_id) return `approvals/${found.request_id}`;
  if (template === "webhook_disabled") {
    return found.endpoint_id && `settings/webhooks/${found.endpoint_id}`;
  }
  if (found.post_id) return `posts/${found.post_id}`;
  return found.channel_id && `channels/${found.channel_id}`;
}
