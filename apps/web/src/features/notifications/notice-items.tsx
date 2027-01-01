import { plural, select } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Link } from "react-router";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { isolate } from "../../ui/dir-text";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { LabelTag } from "../../ui/tag";
import { useProviderName } from "../ai/usage/words";

const noticeSchema = z.object({
  id: z.string(),
  kind: z.string(),
  subject_id: z.string(),
  level: z.string(),
  vars: z
    .object({
      name: z.string().optional(),
      days: z.number().optional(),
      post_id: z.string().optional(),
      published: z.number().optional(),
      channels: z.number().optional(),
      replacement_stopped: z.boolean().optional(),
      operation_kind: z.enum(["edit", "delete"]).optional(),
      reason: z.string().optional(),
      provider: z.string().optional(),
      key_source: z.enum(["workspace", "org"]).optional(),
    })
    .catch({}),
  created_at: z.string(),
  read_at: z.string().nullable().default(null),
});
export type Notice = z.infer<typeof noticeSchema>;

/** What the screen showed, which mark all read sends back: the newest time on it and the snapshot it was read in. */
export interface Shown {
  readonly at: string;
  readonly snapshot: string;
}

export const noticePageSchema = z.object({
  data: z.array(noticeSchema),
  meta: z.object({ next_cursor: z.string().nullable(), snapshot: z.string().optional() }),
});

// The days come from the notice's own variable, else from its level (`g1:7d`: the credential's generation, then the days).
const daysOf = (notice: Notice): number =>
  notice.vars.days ?? (Number.parseInt(/:(\d+)d$/.exec(notice.level)?.[1] ?? "", 10) || 1);

// 0 is the first notice of an unclear post; each later step is a reminder.
const isReminder = (level: string): boolean => {
  const step = /^escalation_(\d+)$/.exec(level)?.[1];
  return step !== undefined && Number(step) > 0;
};

function useWho() {
  const { t } = useLingui();
  const fallback = t({ id: "notices.a_channel", message: "a channel" });
  return (notice: Notice): string => (notice.vars.name === undefined ? fallback : isolate(notice.vars.name));
}

function useChannelSentence() {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const whoOf = useWho();
  return (notice: Notice): string | undefined => {
    const who = whoOf(notice);
    const days = daysOf(notice);
    const shown = formatNumber(days, prefs);
    switch (notice.kind) {
      case "token_expiry":
        return t({
          id: "notices.token_expiry",
          message: plural(days, {
            one: `Access to ${who} ends in 1 day. Reconnect it before then.`,
            other: `Access to ${who} ends in ${shown} days. Reconnect it before then.`,
          }),
        });
      case "reconnect_deadline":
        return t({
          id: "notices.reconnect_deadline",
          message: plural(days, {
            one: `${who} is not connected. Its waiting posts are kept for 1 more day. Those whose time passes meanwhile wait for your answer.`,
            other: `${who} is not connected. Its waiting posts are kept for ${shown} more days. Those whose time passes meanwhile wait for your answer.`,
          }),
        });
      case "channel_at_risk":
        return t({
          id: "notices.channel_at_risk",
          message: `The network refused our connection to ${who} at the last check. Posts to it may not go out.`,
        });
      default:
        return undefined;
    }
  };
}

function useScanSentence() {
  const { t } = useLingui();
  const whoOf = useWho();
  return (notice: Notice): string | undefined => {
    const reminded = isReminder(notice.level) ? "yes" : "no";
    const who = whoOf(notice);
    switch (notice.kind) {
      case "needs_human":
        return t({
          id: "notices.needs_human",
          message: select(reminded, {
            yes: `Reminder: A post to ${who} needs your decision.`,
            other: `A post to ${who} needs your decision.`,
          }),
        });
      case "unverified":
        return t({
          id: "notices.unverified",
          message: select(reminded, {
            yes: `Reminder: A post to ${who} is not confirmed. Check the channel, then tell us what you found.`,
            other: `A post to ${who} is not confirmed. Check the channel, then tell us what you found.`,
          }),
        });
      case "held_media":
        return t({ id: "notices.held_media", message: `A post to ${who} is waiting for its media.` });
      case "drafts_day_30":
        return t({
          id: "notices.drafts_day_30",
          message: `Posts held for ${who} are back in your drafts. Nothing was deleted.`,
        });
      case "feed_failing":
        return t({
          id: "notices.feed_failing",
          message: `The feed ${who} has stopped posting. Open feeds to see why.`,
        });
      case "target_failing":
        return t({
          id: "notices.target_failing",
          message: `The team chat ${who} keeps failing. Open the notification settings to see why.`,
        });
      default:
        return undefined;
    }
  };
}

// What the sweeps find. A published post is named by its opening words; one with no words is only "your post".
function useSweepSentence() {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  return (notice: Notice): string | undefined => {
    if (notice.kind === "approval_reminder") {
      return t({
        id: "notices.approval_reminder",
        message: "A post still needs your approval, and its time is near.",
      });
    }
    if (notice.kind !== "post_published") return undefined;
    const { name, published = 1, channels = 1 } = notice.vars;
    const title = name === undefined ? undefined : isolate(name);
    const what =
      title === undefined
        ? t({ id: "notices.your_post", message: "Your post" })
        : t({ id: "notices.your_post_titled", message: `Your post “${title}”` });
    const sent = formatNumber(published, prefs);
    const total = formatNumber(channels, prefs);
    return t({
      id: "notices.post_published",
      message: plural(channels, {
        one: `${what} went out.`,
        other: `${what} went out on ${sent} of ${total} channels.`,
      }),
    });
  };
}

function useRequestSentence() {
  const { t } = useLingui();
  return (notice: Notice): string | undefined => {
    switch (notice.kind) {
      case "approval_requested":
        return t({ id: "notices.approval_requested", message: "A post needs your approval." });
      case "agent_budget_request":
        return t({
          id: "notices.agent_budget_request",
          message: "An agent has a post over its daily limit. Open the request to allow or refuse it.",
        });
      case "approval_progress":
        return t({ id: "notices.approval_progress", message: "A post is still waiting for your approval." });
      case "approval_approved":
        return t({ id: "notices.approval_approved", message: "Your post was approved." });
      case "approval_rejected":
        return t({ id: "notices.approval_rejected", message: "Your post was rejected." });
      case "approval_changes_requested":
        return t({
          id: "notices.approval_changes_requested",
          message: "Changes were requested on your post.",
        });
      case "approval_undone":
        return t({
          id: "notices.approval_undone",
          message: "A decision on your post was taken back. Its approval is open again.",
        });
      case "approval_blocked":
        return t({
          id: "notices.approval_blocked",
          message: "A post was held back because its approval is missing. Submit it again.",
        });
      case "approval_grant_revoked":
        return t({
          id: "notices.approval_grant_revoked",
          message: "Approval of a post ended because the post changed. Submit it again.",
        });
      case "approval_invalidated":
        return t({
          id: "notices.approval_invalidated",
          message: "The approval policy changed, so a request ended. Submit the post again.",
        });
      case "approval_manifest_changed":
        return t({
          id: "notices.approval_manifest_changed",
          message: "A channel changed what it accepts, so a post needs approval again.",
        });
      case "approval_withdrawn":
        return t({
          id: "notices.approval_withdrawn",
          message: "An approval request on a post you wrote or asked to change was withdrawn.",
        });
      case "approval_no_approver":
        return t({
          id: "notices.approval_no_approver",
          message: "No member can approve a post that is waiting, so it will not go out. Open it to check.",
        });
      default:
        return undefined;
    }
  };
}

/** A change or a removal that did not happen leaves the post on the channel, so it has its own words. */
function useChangeSentence() {
  const { t } = useLingui();
  return (notice: Notice, who: string): string | undefined => {
    const edit = notice.vars.operation_kind === "edit";
    if (notice.vars.operation_kind === undefined) return undefined;
    if (notice.kind === "operation_failed") {
      return edit
        ? t({ id: "notices.edit_failed", message: `A change to a post on ${who} could not be made.` })
        : t({
            id: "notices.delete_failed",
            message: `A post on ${who} could not be deleted. It is still there.`,
          });
    }
    if (notice.kind === "operation_missed") {
      return edit
        ? t({ id: "notices.edit_missed", message: `A change to a post on ${who} was not tried in time.` })
        : t({
            id: "notices.delete_missed",
            message: `A post on ${who} was not deleted in time. It is still there.`,
          });
    }
    return undefined;
  };
}

function usePostSentence() {
  const { t } = useLingui();
  const change = useChangeSentence();
  const fallback = t({ id: "notices.a_channel", message: "a channel" });
  return (notice: Notice): string | undefined => {
    const who = notice.vars.name === undefined ? fallback : isolate(notice.vars.name);
    const changed = change(notice, who);
    if (changed !== undefined) return changed;
    switch (notice.kind) {
      case "client_hold":
        return t({
          id: "notices.client_hold",
          message: "A client put a post on hold. It is not sent until someone releases it.",
        });
      case "operation_failed":
        return t({ id: "notices.operation_failed", message: `A post to ${who} could not be published.` });
      case "operation_late_evidence":
        if (notice.vars.replacement_stopped) {
          return t({
            id: "notices.replacement_stopped",
            message: `A post to ${who} was confirmed after its time. The replacement was stopped, so it is not sent twice.`,
          });
        }
        return t({
          id: "notices.operation_late_evidence",
          message: `New evidence shows a post to ${who} may be live. Check the post.`,
        });
      case "operation_missed":
        if (notice.vars.reason === "provider_not_accepting") {
          return t({
            id: "notices.operation_not_accepted",
            message: `A post to ${who} was not accepted before its time passed, so it was not published.`,
          });
        }
        return t({ id: "notices.operation_missed", message: `A post to ${who} was not published in time.` });
      case "webhook_disabled":
        return t({
          id: "notices.webhook_disabled",
          message:
            "A webhook endpoint was turned off after too many failed deliveries. No events are sent to it.",
        });
      default:
        return undefined;
    }
  };
}

/** A refused AI key: whose key it is, then what stops and what to do. */
function useKeySentence() {
  const { t } = useLingui();
  const providerName = useProviderName();
  return (notice: Notice): string | undefined => {
    if (notice.kind !== "ai_key_failing") return undefined;
    const name = providerName(notice.vars.provider ?? "openai_compatible", null);
    const org = notice.vars.key_source === "org";
    const title = org
      ? t({ id: "ai.usage.notice_org", message: `${name} refused the organization key this workspace uses` })
      : t({ id: "ai.usage.notice_workspace", message: `${name} refused this workspace's key` });
    const body = org
      ? t({
          id: "ai.usage.notice_body_org",
          message: "AI features that use it do not work. Ask an organization Owner or Admin to replace it.",
        })
      : t({ id: "ai.usage.notice_body", message: "AI features that use it do not work. Replace the key." });
    return `${title}. ${body}`;
  };
}

/** What a notification says: the words of its kind, with the channel named only where the notice carries it. */
export function useSentence(): (notice: Notice) => string {
  const { t } = useLingui();
  const channel = useChannelSentence();
  const scan = useScanSentence();
  const request = useRequestSentence();
  const post = usePostSentence();
  const sweep = useSweepSentence();
  const key = useKeySentence();
  const unknown = t({ id: "notices.unknown", message: "Something needs your attention." });
  return (notice) =>
    channel(notice) ??
    sweep(notice) ??
    scan(notice) ??
    request(notice) ??
    post(notice) ??
    key(notice) ??
    unknown;
}

/** What marking everything read answers: how many items it changed, or nothing before it has been asked. */
export function useMarkedSummary(done: number | null): string {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  if (done === null) return "";
  const shown = formatNumber(done, prefs);
  return t({
    id: "notices.marked_all",
    message: plural(done, { one: "1 item marked as read", other: `${shown} items marked as read` }),
  });
}

/**
 * Whether mark all can run now: it needs something unread and the time of the newest item on screen, which it sends so
 * that a notice that came after the screen was read stays unread. When it cannot, `reason` says why.
 */
export function useMarkAllState(unread: number | null, shown: Shown | undefined) {
  const { t } = useLingui();
  if (unread === 0) {
    return {
      unavailable: true,
      reason: t({ id: "notices.mark_all.none", message: "You have no unread notifications." }),
    };
  }
  if (shown === undefined) {
    return {
      unavailable: true,
      reason: t({ id: "notices.mark_all.waiting", message: "Your notifications are not loaded yet." }),
    };
  }
  return { unavailable: false, reason: undefined };
}

type StepLabel = "channels" | "posts" | "post" | "feeds" | "request" | "chat" | "webhooks" | "ai_keys";

// The subject of a token or reconnect notice is a credential and of a post notice an operation or a variant, so a link to
// one post comes only from a notice that names its post.
function nextStep(notice: Notice, ws: string): { to: string; label: StepLabel } | null {
  const post = notice.vars.post_id;
  switch (notice.kind) {
    case "token_expiry":
    case "reconnect_deadline":
    case "channel_at_risk":
      return { to: `/w/${ws}/channels`, label: "channels" };
    case "needs_human":
    case "unverified":
    case "held_media":
      return { to: `/w/${ws}/posts`, label: "posts" };
    case "drafts_day_30":
    case "post_published":
    case "approval_blocked":
    case "approval_grant_revoked":
    case "client_hold":
      return { to: `/w/${ws}/posts/${notice.subject_id}`, label: "post" };
    case "feed_failing":
      return { to: `/w/${ws}/rss`, label: "feeds" };
    case "target_failing":
      return { to: `/w/${ws}/settings/notifications`, label: "chat" };
    case "webhook_disabled":
      return { to: `/w/${ws}/settings/webhooks`, label: "webhooks" };
    case "ai_key_failing":
      return { to: `/w/${ws}/settings/agents#ai-keys`, label: "ai_keys" };
    case "approval_requested":
    case "approval_reminder":
    case "agent_budget_request":
    case "approval_progress":
    case "approval_rejected":
    case "approval_changes_requested":
      return { to: `/w/${ws}/approvals/${notice.subject_id}`, label: "request" };
    case "approval_no_approver":
    case "approval_approved":
    case "approval_undone":
    case "approval_invalidated":
    case "approval_manifest_changed":
    case "approval_withdrawn":
    case "operation_failed":
    case "operation_late_evidence":
    case "operation_missed":
      return post === undefined ? null : { to: `/w/${ws}/posts/${post}`, label: "post" };
    default:
      return null;
  }
}

const STEP_WORDS: Record<StepLabel, React.ReactNode> = {
  channels: <Trans id="notices.open_channels">Open channels</Trans>,
  posts: <Trans id="notices.open_posts">Open posts</Trans>,
  post: <Trans id="notices.open_post">Open the post</Trans>,
  feeds: <Trans id="notices.open_feeds">Open feeds</Trans>,
  request: <Trans id="notices.open_request">Open the request</Trans>,
  chat: <Trans id="notices.open_chat_settings">Open the notification settings</Trans>,
  webhooks: <Trans id="notices.open_webhooks">Open webhooks</Trans>,
  ai_keys: <Trans id="ai.keys.title">AI keys</Trans>,
};

/** One notification: its words, its time, whether it is unread, its next step and, when it is unread, the way to mark it read. */
export function NoticeItem({
  notice,
  ws,
  sentence,
  busy,
  onMarkRead,
  onFollow,
}: {
  notice: Notice;
  ws: string;
  sentence: (notice: Notice) => string;
  /** The server has not yet answered a mark of this item. */
  busy?: boolean;
  onMarkRead?: (notice: Notice) => void;
  onFollow?: () => void;
}) {
  const { t } = useLingui();
  const step = nextStep(notice, ws);
  const when = new Date(notice.created_at);
  const unread = notice.read_at === null;
  return (
    <Card
      as="li"
      data-testid="notice"
      data-kind={notice.kind}
      data-read={unread ? "no" : "yes"}
      className="items-start"
    >
      {unread ? <LabelTag name={t({ id: "notices.unread", message: "Unread" })} /> : null}
      <p>{sentence(notice)}</p>
      {Number.isNaN(when.getTime()) ? null : (
        <span className="text-sm text-text-muted">
          <LocalizedDateTime value={when} timeZone={readZone()} />
        </span>
      )}
      <span className="flex flex-wrap items-center gap-3">
        {step === null ? null : (
          <Link
            to={step.to}
            {...(onFollow ? { onClick: onFollow } : {})}
            className="min-h-6 pointer-coarse:min-h-11 link-alone"
          >
            {STEP_WORDS[step.label]}
          </Link>
        )}
        {unread && onMarkRead ? (
          <Button data-testid="notice-read" busy={busy === true} onPress={() => onMarkRead(notice)}>
            <Trans id="notices.mark_read">Mark as read</Trans>
          </Button>
        ) : null}
      </span>
    </Card>
  );
}
