import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Temporal } from "temporal-polyfill";
import { formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { useFormatPrefs } from "../../ui/localized";
import { TextField } from "../../ui/text-field";
import type { Bulk } from "./use-bulk";

// The furthest one move takes a post, forwards or back.
const MOST_DAYS = 365;

function daysBetween(from: string | undefined, to: string): number | null {
  if (from === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
  return Temporal.PlainDate.from(from).until(to).days;
}

function useWhyNot(start: string | undefined, days: number | null): string | undefined {
  const { t } = useLingui();
  if (start === undefined)
    return t({ id: "posts.bulk.no_times", message: "None of the chosen posts has a coming time to move." });
  if (days === null) return t({ id: "posts.bulk.date_first", message: "Choose the new day first." });
  if (days === 0) return t({ id: "posts.bulk.same_day", message: "This is the day it already has." });
  if (Math.abs(days) > MOST_DAYS)
    return t({ id: "posts.bulk.day_far", message: "Choose a day within a year of the present one." });
  return undefined;
}

function DaysWords({ days }: { days: number }) {
  const { t } = useLingui();
  const count = Math.abs(days);
  const shown = formatNumber(count, useFormatPrefs());
  const later = t({
    id: "posts.bulk.later",
    message: plural(count, {
      one: "All chosen posts move 1 day later. Each keeps its own time of day.",
      other: `All chosen posts move ${shown} days later. Each keeps its own time of day.`,
    }),
  });
  const earlier = t({
    id: "posts.bulk.earlier",
    message: plural(count, {
      one: "All chosen posts move 1 day earlier. Each keeps its own time of day.",
      other: `All chosen posts move ${shown} days earlier. Each keeps its own time of day.`,
    }),
  });
  return (
    <p data-testid="bulk-move-days" role="status">
      {days > 0 ? later : earlier}
    </p>
  );
}

// The person names the new day of the post that goes out first; every chosen post moves by the same number of days.
export function BulkMove({ bulk, stopped }: { bulk: Bulk; stopped: string | undefined }) {
  const { t } = useLingui();
  const [typed, setTyped] = useState<string | null>(null);
  const day = typed ?? bulk.earliest ?? "";
  const days = daysBetween(bulk.earliest, day);
  const why = useWhyNot(bulk.earliest, days);
  const reason = stopped ?? why;
  return (
    <div className="flex flex-col items-start gap-3">
      <TextField
        type="date"
        testId="bulk-day"
        label={t({ id: "posts.bulk.new_day", message: "New day for the earliest post" })}
        value={day}
        onChange={setTyped}
      />
      {why === undefined && days !== null ? <DaysWords days={days} /> : null}
      <Button
        data-testid="bulk-move"
        busy={bulk.busy}
        aria-disabled={reason !== undefined}
        {...(reason === undefined ? {} : { reason })}
        onPress={() => days !== null && void bulk.move(days)}
      >
        {t({ id: "posts.bulk.move", message: "Move" })}
      </Button>
    </div>
  );
}
