import { Trans, useLingui } from "@lingui/react/macro";
import {
  type DstNote,
  dstNote,
  nextOccurrences,
  type Occurrence,
  parseRule,
} from "@shoutory/core/time/rrule";
import { useMemo, useState } from "react";
import { formatDate } from "../../i18n/i18n";
import { useFormatPrefs } from "../../ui/localized";
import { browserKnowsZone } from "../../zones/known-zone";
import { UnknownZoneNote } from "../../zones/unknown-zone";
import { useTemporal } from "../../zones/zone-pair";

const PREVIEW = 5;
const WHEN = {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
} as const;

export interface PreviewRule {
  readonly rule: string;
  readonly startsOn: string;
  readonly time: string;
  readonly tz: string;
}

// One date in the rule's zone, with the UTC instant on hover.
function When({ instant, zone }: { instant: string; zone: string }) {
  const prefs = useFormatPrefs();
  const { t } = useLingui();
  const utc = formatDate(new Date(instant), prefs, "UTC", WHEN);
  return (
    <time dateTime={instant} title={t({ id: "recurring.preview.utc", message: `UTC ${utc}` })}>
      {formatDate(new Date(instant), prefs, zone, WHEN)}
    </time>
  );
}

// A time that does not exist on a date goes out at the first time that does.
function GapNote({ one, rule }: { one: Occurrence; rule: PreviewRule }) {
  const prefs = useFormatPrefs();
  const { t } = useLingui();
  const day = formatDate(new Date(one.instant), prefs, rule.tz, { day: "numeric", month: "short" });
  const sent = formatDate(new Date(one.instant), prefs, rule.tz, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const { time } = rule;
  return (
    <p data-testid="recurring-gap-note" className="text-sm text-text-muted">
      {t({
        id: "recurring.preview.gap",
        message: `${time} does not exist on ${day}; that post goes out at ${sent} instead`,
      })}
    </p>
  );
}

function ChangeNote({ rule, note }: { rule: PreviewRule; note: DstNote }) {
  const prefs = useFormatPrefs();
  const { t } = useLingui();
  const moved = formatDate(new Date(note.instant), prefs, "UTC", WHEN);
  const { time } = rule;
  return (
    <p data-testid="recurring-dst-note" className="text-sm text-text-muted">
      {t({
        id: "recurring.preview.dst",
        message: `Your next DST change moves ${time} to ${moved} UTC; the post stays at ${time} local`,
      })}
    </p>
  );
}

// The dates are worked out again only when a field the rule is made of changes, or the instant they count from does.
function useDates(rule: PreviewRule, from: string, ready: boolean) {
  return useMemo(() => {
    const parsed = ready && browserKnowsZone(rule.tz) ? parseRule(rule.rule) : null;
    if (parsed === null || !parsed.ok) return null;
    const found = nextOccurrences(parsed.rule, rule.startsOn, rule.time, rule.tz, from, PREVIEW);
    const note =
      found.length === 0 ? null : dstNote(parsed.rule, rule.startsOn, rule.time, rule.tz, from, PREVIEW);
    return { found, note };
  }, [ready, rule.rule, rule.startsOn, rule.time, rule.tz, from]);
}

/**
 * The next five dates the rule gives, computed in the browser from the same code the server expands with. A form passes
 * one `from` for as long as it is open, so typing in it never moves the dates; without one the preview counts from when
 * it first showed. The caller shows it only for a rule that is valid.
 */
export function Preview({ rule, from }: { rule: PreviewRule; from?: string }) {
  const ready = useTemporal();
  const [shown] = useState(() => new Date().toISOString());
  const dates = useDates(rule, from ?? shown, ready);
  if (dates === null) return <UnknownZoneNote zone={rule.tz} />;
  if (dates.found.length === 0) {
    return (
      <p data-testid="recurring-preview-empty" className="text-text-muted">
        <Trans id="recurring.preview.none">This rule has no more dates.</Trans>
      </p>
    );
  }
  const gap = dates.found.find((one) => one.resolution === "gap_shifted");
  return (
    <div className="flex flex-col gap-2">
      <ol data-testid="recurring-preview" className="flex flex-col gap-1">
        {dates.found.map((one) => (
          <li key={one.occurrenceLocal}>
            <When instant={one.instant} zone={rule.tz} />
          </li>
        ))}
      </ol>
      {dates.note === null ? null : <ChangeNote rule={rule} note={dates.note} />}
      {gap === undefined ? null : <GapNote one={gap} rule={rule} />}
    </div>
  );
}
