import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { isRemappable, type Owner, ownerOf } from "../features/calendar/shortcut-match";
import { WEEKDAYS, weekdayName } from "../features/calendar/week-info";
import { tagOf } from "../i18n/i18n";
import { useFormatPrefs } from "../ui/localized";
import { Select } from "../ui/select";
import { Switch } from "../ui/switch";
import { TextField } from "../ui/text-field";
import { setMoveKey, setShortcuts, setWeekStart, useMoveKey, useShortcuts, useWeekStart } from "./prefs";

const FOLLOW = "follow";

function useOwnerWords(): Record<Owner, string> {
  const { t } = useLingui();
  return {
    press: t({ id: "account.calendar.owner.press", message: "pressing the focused button" }),
    confirm: t({ id: "account.calendar.owner.confirm", message: "confirming a move" }),
    cancel: t({ id: "account.calendar.owner.cancel", message: "cancelling a move" }),
    focus: t({ id: "account.calendar.owner.focus", message: "moving between controls" }),
    arrows: t({ id: "account.calendar.owner.arrows", message: "moving a post to another day" }),
  };
}

function MoveKeyField() {
  const { t } = useLingui();
  const owners = useOwnerWords();
  const current = useMoveKey();
  const [taken, setTaken] = useState<Owner | null>(null);
  const [text, setText] = useState(current);
  const job = taken === null ? "" : owners[taken];
  const use = (typed: string) => {
    const key = [...typed].at(-1) ?? "";
    setText(key);
    if (key === "") return;
    if (isRemappable(key)) {
      setTaken(null);
      setMoveKey(key);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <TextField
        label={t({ id: "account.calendar.move_key", message: "Key that starts a move on the calendar" })}
        testId="move-key"
        placeholder={t({ id: "account.ph.move_key", message: "M" })}
        ltr
        value={text}
        onChange={use}
        // A key that does another job is refused with its owner named; Tab keeps moving focus.
        onKeyDown={(event) => {
          const owner = ownerOf(event.key);
          if (owner === null || event.key === "Tab") return;
          event.preventDefault();
          setTaken(owner);
        }}
        {...(taken === null
          ? {}
          : {
              errorMessage: t({
                id: "account.calendar.move_key_taken",
                message: `That key is used for ${job}. Choose another.`,
              }),
            })}
      />
      <p className="text-sm text-text-muted">
        <Trans id="account.calendar.move_key_hint">One letter, digit or sign. The default is M.</Trans>
      </p>
    </div>
  );
}

/** The calendar's choices of this person: the first day of the week and the single-key shortcut with its switch. */
export function CalendarPrefs() {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const tag = tagOf(prefs);
  const start = useWeekStart();
  const shortcuts = useShortcuts();
  return (
    <div className="flex flex-col gap-5" data-testid="calendar-prefs">
      <Select
        label={t({ id: "account.calendar.week_start", message: "First day of the week" })}
        testId="pref-week-start"
        value={start === null ? FOLLOW : String(start)}
        onChange={(key) => setWeekStart(key === FOLLOW ? null : Number(key))}
        options={[
          {
            value: FOLLOW,
            label: t({ id: "account.calendar.week_follow", message: "Follow the workspace" }),
          },
          ...WEEKDAYS.map((day) => ({ value: String(day), label: weekdayName(day, tag) })),
        ]}
      />
      <Switch
        label={t({ id: "account.calendar.shortcuts", message: "Single-key shortcuts" })}
        isSelected={shortcuts}
        onChange={setShortcuts}
      />
      {shortcuts ? <MoveKeyField /> : null}
    </div>
  );
}
