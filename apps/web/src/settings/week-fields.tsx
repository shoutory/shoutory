import { Trans, useLingui } from "@lingui/react/macro";
import { Checkbox, CheckboxGroup, Label } from "react-aria-components";
import { localeWeek, WEEKDAYS, weekdayName } from "../features/calendar/week-info";
import { type FormatPrefs, tagOf } from "../i18n/i18n";
import { Button } from "../ui/button";
import { useFormatPrefs } from "../ui/localized";
import { Select } from "../ui/select";

// What the workspace stores: a first day of the week (an ISO weekday) and a weekend, or null for the language's own.
export interface WeekDraft {
  readonly start: number | null;
  readonly weekend: readonly number[] | null;
}

const DEFAULT = "default";
const nameOf = (day: number, prefs: FormatPrefs): string => weekdayName(day, tagOf(prefs));

/** The first day of the week and the weekend of a workspace: unset shows the language's own, named. */
export function WeekFields({
  value,
  onChange,
  readOnly,
}: {
  value: WeekDraft;
  onChange: (next: WeekDraft) => void;
  readOnly: boolean;
}) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const base = localeWeek(prefs.locale);
  const shown = value.weekend ?? base.weekend;
  const first = nameOf(base.firstDay, prefs);
  return (
    <fieldset className="flex flex-col gap-3" data-testid="week-fields">
      <legend className="text-sm font-medium">
        <Trans id="settings.general.week">Week</Trans>
      </legend>
      <Select
        label={t({ id: "settings.general.week_start", message: "First day of the week" })}
        testId="week-start"
        value={value.start === null ? DEFAULT : String(value.start)}
        unavailable={readOnly}
        onChange={(key) => onChange({ ...value, start: key === DEFAULT ? null : Number(key) })}
        options={[
          {
            value: DEFAULT,
            label: t({
              id: "settings.general.week_default",
              message: `Language default (${first})`,
            }),
          },
          ...WEEKDAYS.map((day) => ({ value: String(day), label: nameOf(day, prefs) })),
        ]}
      />
      <CheckboxGroup
        isReadOnly={readOnly}
        value={shown.map(String)}
        onChange={(keys) => onChange({ ...value, weekend: keys.map(Number).sort((a, b) => a - b) })}
        className="flex flex-col gap-2"
        data-testid="weekend-days"
        data-explicit={value.weekend === null ? "false" : "true"}
      >
        <Label className="text-sm font-medium">
          <Trans id="settings.general.weekend">Weekend days</Trans>
        </Label>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {WEEKDAYS.map((day) => (
            <Checkbox
              key={day}
              value={String(day)}
              className="flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-offset-2 data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus"
            >
              {nameOf(day, prefs)}
            </Checkbox>
          ))}
        </div>
      </CheckboxGroup>
      {value.weekend === null ? (
        <p className="text-sm text-text-muted" data-testid="weekend-default-note">
          <Trans id="settings.general.weekend_default">
            These are the language's weekend days. Change one to set your own.
          </Trans>
        </p>
      ) : readOnly ? null : (
        <div>
          <Button data-testid="weekend-reset" onPress={() => onChange({ ...value, weekend: null })}>
            <Trans id="settings.general.weekend_reset">Use the language's weekend</Trans>
          </Button>
        </div>
      )}
    </fieldset>
  );
}
