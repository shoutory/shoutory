import { Trans } from "@lingui/react/macro";
import { readZone } from "../../account/prefs";
import { formatDate } from "../../i18n/i18n";
import { DirText } from "../../ui/dir-text";
import { useFormatPrefs } from "../../ui/localized";
import { cityOf } from "../../zones/zone-picker";
import type { Colour } from "../labels/label-data";
import { wordOf } from "../posts/post-facts";
import { LocaleTag, TargetLabel, UnscheduledMark } from "../posts/post-words";
import { type CalendarItem, colourOf } from "./calendar-data";
import { awaitsSending, factsOfItem, needsAttention } from "./status-groups";

// Full class names, so the stylesheet scan finds each one. The stripe is the first label's colour, beside its name in the
// quick view; a colour the card does not know is the neutral one and no member text reaches a style attribute.
const STRIPE: Record<Colour, string> = {
  red: "border-s-label-red",
  orange: "border-s-label-orange",
  green: "border-s-label-green",
  teal: "border-s-label-teal",
  blue: "border-s-label-blue",
  purple: "border-s-label-purple",
  pink: "border-s-label-pink",
  grey: "border-s-label-grey",
};

export const CLOCK: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };

/** The class of a link in the calendar's text, shared by the screen and the quick view. */
export const LINK = "min-h-6 pointer-coarse:min-h-11 link-alone";

// In a time grid the card is as tall as its event. A part that does not fit wraps whole into a column out of sight, so
// that no line is cut. The time and the channel share one line, so that one line of the text fits under them.
const TIMED =
  "in-[.calendar-timed]:min-h-0 in-[.calendar-timed]:flex-1 in-[.calendar-timed]:flex-wrap " +
  "in-[.calendar-timed]:content-start in-[.calendar-timed]:gap-0 in-[.calendar-timed]:overflow-hidden " +
  "in-[.calendar-timed]:py-0 in-[.calendar-timed]:*:w-full in-[.calendar-timed]:*:shrink-0";

interface CardProps {
  item: CalendarItem;
  /** The channel and the platform, from the workspace's lists; a card without them still shows its text. */
  channel?: string;
  provider?: string;
  /** The channel needs to be connected again. */
  reconnect?: boolean;
  /** The viewer's zone; the stored one when omitted. */
  zone?: string;
  /** The post is being moved with the keyboard. */
  moving?: boolean;
  /** When the item was read: a time that had passed by then is not said to be still to come. */
  at?: Date | undefined;
}

function Times({ item, zone }: { item: CalendarItem; zone: string }) {
  const prefs = useFormatPrefs();
  const at = new Date(item.due_at);
  const post = item.due_tz !== zone;
  return (
    <span
      className="min-w-0 text-sm text-text-muted in-[.calendar-timed]:leading-snug"
      data-testid="card-time"
    >
      <DirText dir="ltr">{formatDate(at, prefs, zone, CLOCK)}</DirText>
      {post ? (
        <>
          {" "}
          <DirText dir="ltr">{formatDate(at, prefs, item.due_tz, CLOCK)}</DirText>{" "}
          <DirText>{cityOf(item.due_tz, prefs.locale)}</DirText>
        </>
      ) : null}
    </span>
  );
}

/** One scheduled target as a card: its channel, time, excerpt as text, status in words and the first label's stripe. */
export function CalendarCard({
  item,
  channel,
  provider,
  reconnect = false,
  zone = readZone(),
  moving = false,
  at,
}: CardProps) {
  const missed = item.state === "missed";
  const attention = needsAttention(item);
  const first = item.labels[0];
  const ring = moving ? "ring-4 ring-focus" : attention ? "ring-2 ring-attention" : "";
  return (
    <div
      data-testid="calendar-card"
      data-state={item.state}
      data-variant={item.variant_id}
      {...(moving ? { "data-moving": "true" } : {})}
      className={`flex min-w-0 flex-col gap-1 rounded-sm bg-surface px-2 py-1 text-start text-text ${ring} ${TIMED}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2 in-[.calendar-timed]:flex-nowrap">
        <Times item={item} zone={zone} />
        {channel === undefined ? null : (
          <span
            data-testid="card-channel"
            className="min-w-0 text-sm wrap-anywhere in-[.calendar-timed]:flex-1 in-[.calendar-timed]:basis-0 in-[.calendar-timed]:truncate in-[.calendar-timed]:leading-snug"
          >
            <DirText>{channel}</DirText>
            <LocaleTag locale={item.locale} />
          </span>
        )}
      </div>
      <div
        data-testid="card-label"
        data-colour={first === undefined ? undefined : colourOf(first.colour)}
        className={`min-w-0 ${first === undefined ? "" : `border-s-4 ps-2 ${STRIPE[colourOf(first.colour)]}`}`}
      >
        <p
          dir="auto"
          className={`line-clamp-2 text-sm wrap-anywhere in-[.calendar-timed]:line-clamp-1 ${missed ? "line-through" : ""}`}
        >
          {item.excerpt}
        </p>
      </div>
      <UnscheduledMark shown={item.unscheduled_change} />
      <p className="text-sm text-text-muted wrap-anywhere">
        <span aria-hidden="true">{attention ? "! " : ""}</span>
        <TargetLabel word={wordOf(factsOfItem(item), at)} provider={provider ?? ""} channel={channel ?? ""} />
        {reconnect && awaitsSending(item) ? (
          <>
            {" "}
            <span data-testid="card-plug">
              <Trans id="calendar.card.reconnect">Reconnect the channel</Trans>
            </span>
          </>
        ) : null}
      </p>
    </div>
  );
}
