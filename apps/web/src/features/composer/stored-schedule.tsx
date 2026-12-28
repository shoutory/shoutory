import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";
import { keyWords } from "../../i18n/reason-words";
import { DirText, nameList } from "../../ui/dir-text";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { cityOf } from "../../zones/zone-picker";
import { isToBeSent, type Target } from "./composer-data";

// One line for the channels that go out together: a scheduled time, or a time that still waits for an approval.
// `nameOf` is given where there is more than one line, so that each says which channels it is about.
function TimeLine({ targets, nameOf }: { targets: readonly Target[]; nameOf: Props["nameOf"] | null }) {
  const prefs = useFormatPrefs();
  const [target] = targets;
  if (!target || target.due_at === null || target.due_tz === null) return null;
  const when = <LocalizedDateTime value={new Date(target.due_at)} timeZone={target.due_tz} />;
  const city = <DirText>{cityOf(target.due_tz, prefs.locale)}</DirText>;
  return (
    <p>
      {nameOf === null ? null : `${nameList(targets.map((one) => nameOf(one.channel_id)))}: `}
      {target.schedule_state === "scheduled" ? (
        <Trans id="composer.stored.scheduled">
          Scheduled for {when} ({city}).
        </Trans>
      ) : (
        <Trans id="composer.stored.waiting">
          Waiting for approval, for {when} ({city}).
        </Trans>
      )}
    </p>
  );
}

const timeKey = (one: Target) => `${one.schedule_state === "scheduled"}|${one.due_at}|${one.due_tz}`;

interface Props {
  readonly targets: readonly Target[];
  readonly nameOf: (channelId: string) => string;
  readonly postPath: string;
}

/** What the server holds for this post: when it goes, or why it waits. A held channel never reads as scheduled. */
export function StoredSchedule({ targets, nameOf, postPath }: Props) {
  const waiting = targets.filter((one) => isToBeSent(one) && one.published_at === null);
  if (waiting.length === 0) return null;
  const held = waiting.filter((one) => one.hold_reason !== null);
  const free = waiting.filter((one) => one.hold_reason === null);
  const times = Map.groupBy(free, timeKey);
  const reasons = [...new Set(held.map((one) => one.hold_reason ?? ""))];
  const namesFor = (reason: string) =>
    nameList(held.filter((one) => one.hold_reason === reason).map((one) => nameOf(one.channel_id)));
  return (
    <div data-testid="stored-schedule" className="flex flex-col items-start gap-1">
      {[...times].map(([key, group]) => (
        <TimeLine key={key} targets={group} nameOf={times.size > 1 ? nameOf : null} />
      ))}
      {reasons.map((reason) => (
        <p key={reason}>
          {free.length > 0 ? `${namesFor(reason)}: ` : null}
          {keyWords(reason)?.message}
        </p>
      ))}
      {waiting.some((one) => one.actions.includes("unschedule")) ? (
        <Link to={postPath} className="min-h-6 pointer-coarse:min-h-11 text-link underline">
          <Trans id="composer.stored.unschedule">Open the post to unschedule it</Trans>
        </Link>
      ) : null}
    </div>
  );
}
