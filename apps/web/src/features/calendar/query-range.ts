import { Temporal } from "temporal-polyfill";
import { type StatusGroup, statesOf } from "./status-groups";

export const VIEWS = ["month", "week", "day", "list"] as const;
export type View = (typeof VIEWS)[number];

/** The FullCalendar view each of ours shows. */
export const FC_VIEW: Record<View, string> = {
  month: "dayGridMonth",
  week: "timeGridWeek",
  day: "timeGridDay",
  list: "listWeek",
};

const MONTH_DAYS = 42;
const MAX_IDS = 10;

// The first day of the grid and how many days it shows: a month is always six weeks, a week and the list one week.
function grid(
  view: View,
  date: Temporal.PlainDate,
  firstDay: number,
): { start: Temporal.PlainDate; days: number } {
  if (view === "day") return { start: date, days: 1 };
  const anchor = view === "month" ? date.with({ day: 1 }) : date;
  const back = (anchor.dayOfWeek - firstDay + 7) % 7;
  return { start: anchor.subtract({ days: back }), days: view === "month" ? MONTH_DAYS : 7 };
}

/**
 * The instants a view covers, in the viewer's zone: from the start of its first day to the start of the day after its
 * last: at most 42 days, so a request is never over the 62 the server allows. The date is a valid `YYYY-MM-DD`.
 */
export function queryRange(
  view: View,
  date: string,
  firstDay: number,
  zone: string,
): { from: string; to: string } {
  const { start, days } = grid(view, Temporal.PlainDate.from(date), firstDay);
  const at = (day: Temporal.PlainDate) => day.toZonedDateTime(zone).toInstant().toString();
  return { from: at(start), to: at(start.add({ days })) };
}

export interface Filters {
  channels: readonly string[];
  labels: readonly string[];
  campaigns: readonly string[];
  status: StatusGroup | null;
  kinds: readonly string[];
}

/** The path of the calendar read for a range and the filters; an empty filter is not sent. */
export function calendarPath(
  workspace: string,
  range: { from: string; to: string },
  filters: Filters,
): string {
  const query = new URLSearchParams({ from: range.from, to: range.to });
  const lists: [string, readonly string[]][] = [
    ["channels", filters.channels],
    ["labels", filters.labels],
    ["campaigns", filters.campaigns],
    ["author_kinds", filters.kinds],
  ];
  for (const [name, ids] of lists) {
    if (ids.length > 0) query.set(name, ids.slice(0, MAX_IDS).join(","));
  }
  const states = statesOf(filters.status);
  if (states !== null) query.set("states", states);
  return `/api/v1/workspaces/${workspace}/calendar?${query}`;
}
