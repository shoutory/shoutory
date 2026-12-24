import { useLingui } from "@lingui/react/macro";
import { formatNumber } from "../../i18n/i18n";
import { useFormatPrefs } from "../../ui/localized";

// What the last read of a feed with a queue did with its new items, each reason for a draft in words.
function useReasons(): { words: Record<string, string>; other: string } {
  const { t } = useLingui();
  return {
    other: t({ id: "rss.reason.not_scheduled", message: "they could not be scheduled" }),
    words: {
      daily_cap: t({ id: "rss.reason.daily_cap", message: "the daily limit of this feed was reached" }),
      too_long: t({ id: "rss.reason.too_long", message: "the text is too long for a channel" }),
      variable_unresolved: t({ id: "rss.reason.variable", message: "a variable in the text has no value" }),
      unsupported: t({ id: "rss.reason.unsupported", message: "a channel needs a photo or video" }),
      channel_not_connected: t({ id: "rss.reason.not_connected", message: "a channel is not connected" }),
      queue_paused: t({ id: "rss.reason.queue_paused", message: "the queue is paused" }),
      channel_not_in_queue: t({
        id: "rss.reason.not_in_queue",
        message: "the queue no longer posts to a channel of this feed",
      }),
      no_free_slot: t({ id: "rss.reason.no_free_slot", message: "the queue has no free time" }),
      no_eligible_approver: t({ id: "rss.reason.no_approver", message: "nobody can approve them" }),
      empty: t({ id: "rss.reason.empty", message: "there was no text to post" }),
    },
  };
}

export function QueueCounts({ queued, drafts }: { queued: number; drafts: Record<string, number> }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const { words, other } = useReasons();
  const kept = formatNumber(
    Object.values(drafts).reduce((sum, count) => sum + count, 0),
    prefs,
  );
  const went = formatNumber(queued, prefs);
  return (
    <div className="text-sm text-text-muted">
      <p data-testid="rss-counts">
        {t({ id: "rss.counts.queued", message: `${went} went into the queue, ${kept} stayed drafts` })}
      </p>
      <ul data-testid="rss-reasons">
        {Object.entries(drafts).map(([reason, count]) => (
          <li key={reason}>
            {formatNumber(count, prefs)}: {words[reason] ?? other}
          </li>
        ))}
      </ul>
    </div>
  );
}
