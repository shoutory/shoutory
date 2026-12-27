import { Trans, useLingui } from "@lingui/react/macro";
import { readZone } from "../../account/prefs";
import { formatDate } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { Choice, Choices } from "../../ui/choices";
import { useFormatPrefs } from "../../ui/localized";
import { TextField } from "../../ui/text-field";
import { browserKnowsZone } from "../../zones/known-zone";
import { UNKNOWN_ZONE } from "../../zones/unknown-zone";
import { useTemporal, zonePair } from "../../zones/zone-pair";
import { cityOf, ZonePicker } from "../../zones/zone-picker";

// The zone of this post, the same moment in the member's own zone while choosing, and the next valid time after a gap.
function ZoneFields({
  zone,
  onZone,
  local,
  fold,
  hint,
  onHint,
}: {
  zone: string;
  onZone: (zone: string) => void;
  local: string;
  fold: string;
  hint: string | null;
  onHint: (time: string) => void;
}) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const ready = useTemporal();
  const pair = ready ? zonePair(local, zone, readZone(), fold, prefs) : null;
  const time = hint?.slice(11, 16) ?? "";
  return (
    <>
      <ZonePicker
        label={t({ id: "composer.schedule.zone_label", message: "Post time zone" })}
        value={zone}
        onChange={onZone}
      />
      <p data-testid="zone-pair" aria-live="polite" className="min-h-6 text-sm">
        {pair}
      </p>
      {hint === null ? null : (
        <Button data-testid="schedule-gap-hint" onPress={() => onHint(hint)}>
          {t({ id: "composer.schedule.gap_hint", message: `Choose ${time}` })}
        </Button>
      )}
    </>
  );
}

// What the field says for each reason a time is refused.
function useTimeWords(date: string): Record<string, string> {
  const { t } = useLingui();
  return {
    passed: t({
      id: "composer.schedule.passed",
      message: "That time has passed. Pick a later time or publish now.",
    }),
    local_time_nonexistent: t({
      id: "composer.schedule.gap",
      message: `This time does not exist on ${date}. Pick another time`,
    }),
    local_time_ambiguous: t({
      id: "composer.schedule.fold",
      message: "That time happens twice. Choose which one.",
    }),
    invalid_local: t({ id: "composer.schedule.invalid", message: "Enter a date and a time." }),
    invalid_zone: t({
      id: "composer.schedule.invalid_zone",
      message: "That time zone is not recognised. Pick a zone from the list and try again.",
    }),
  };
}

export function ScheduleField({
  zone,
  onZone,
  value,
  onChange,
  problem,
  fold,
  onFold,
  hint,
}: {
  zone: string;
  onZone: (zone: string) => void;
  value: string;
  onChange: (value: string) => void;
  problem: string | null;
  fold: string;
  onFold: (fold: string) => void;
  hint: string | null;
}) {
  const { t, i18n } = useLingui();
  const prefs = useFormatPrefs();
  const city = cityOf(zone, i18n.locale === "ar" ? "ar" : "en");
  const day = value.slice(0, 10);
  const date = /^\d{4}-\d\d-\d\d$/.test(day) ? formatDate(new Date(`${day}T12:00:00Z`), prefs, "UTC") : day;
  const words = useTimeWords(date);
  const refusal = problem === null ? undefined : (words[problem] ?? words.invalid_local);
  // A zone this browser does not know is said at once: no time can be set in it, whatever is typed.
  const said = browserKnowsZone(zone) ? refusal : i18n._(UNKNOWN_ZONE);
  return (
    <div data-testid="schedule-problem" className="flex flex-col gap-3">
      <TextField
        type="datetime-local"
        ltr
        testId="schedule-when"
        label={t({ id: "composer.schedule.label", message: `Date and time (Time zone: ${city})` })}
        value={value}
        onChange={onChange}
        {...(said === undefined ? {} : { errorMessage: said })}
      />
      <ZoneFields zone={zone} onZone={onZone} local={value} fold={fold} hint={hint} onHint={onChange} />
      {problem === "local_time_ambiguous" ? (
        <Choices
          label={t({ id: "composer.schedule.fold_label", message: "Which one" })}
          value={fold}
          onChange={onFold}
        >
          <Choice value="earlier" testId="fold-earlier">
            <Trans id="composer.schedule.earlier">Earlier</Trans>
          </Choice>
          <Choice value="later" testId="fold-later">
            <Trans id="composer.schedule.later">Later</Trans>
          </Choice>
        </Choices>
      ) : null}
    </div>
  );
}

/** The refusals the field itself names. */
export const INLINE = new Set([
  "local_time_nonexistent",
  "local_time_ambiguous",
  "invalid_local",
  "invalid_zone",
  "in_the_past",
]);

/** The word the field says for a refusal, or nothing where the refusal is shown apart from the field. */
export function problemOf(passed: boolean, reason: string): string | null {
  if (passed || reason === "in_the_past") return "passed";
  return INLINE.has(reason) ? reason : null;
}
