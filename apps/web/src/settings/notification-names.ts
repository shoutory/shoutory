import { useLingui } from "@lingui/react/macro";
import type { Group } from "./notification-data";

// The words for the event groups, shared by the matrix and the target list.
export function useGroupNames(): Record<Group, string> {
  const { t } = useLingui();
  return {
    approval_requests: t({
      id: "settings.notifications.group.approval_requests",
      message: "Approval requests",
    }),
    approval_results: t({ id: "settings.notifications.group.approval_results", message: "Approval results" }),
    published: t({ id: "settings.notifications.group.published", message: "Posts that went out" }),
    post_failed: t({ id: "settings.notifications.group.post_failed", message: "Posts that failed" }),
    post_missed: t({ id: "settings.notifications.group.post_missed", message: "Posts that were missed" }),
    post_held: t({ id: "settings.notifications.group.post_held", message: "Posts held back" }),
    needs_check: t({ id: "settings.notifications.group.needs_check", message: "Items that need a check" }),
    channel_access: t({ id: "settings.notifications.group.channel_access", message: "Channel access" }),
    feed_stopped: t({ id: "settings.notifications.group.feed_stopped", message: "Feeds that stopped" }),
    webhooks: t({ id: "settings.notifications.group.webhooks", message: "Webhooks" }),
    ai_key: t({ id: "settings.notifications.group.ai_key", message: "AI key problems" }),
  };
}
