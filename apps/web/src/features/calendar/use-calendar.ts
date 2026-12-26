import { useMemo, useRef } from "react";
import { useSearchParams } from "react-router";
import { readCalendarView, readZone, setCalendarView, useWeekStart } from "../../account/prefs";
import { useFormatPrefs } from "../../ui/localized";
import { dateOf } from "./calendar-dates";
import { defaultView } from "./default-view";
import { eventOf } from "./drag/drop-target";
import { type ChosenFilters, NO_CHOICE } from "./filters";
import { calendarPath, type Filters, queryRange, type View } from "./query-range";
import { GROUP_KEYS } from "./status-groups";
import { type ItemsState, useCalendarItems } from "./use-calendar-items";
import { useChangeCount } from "./use-change-note";
import { useLiveEvents } from "./use-live-events";
import { useWorkspaceWeek } from "./use-workspace-week";
import { resolveWeek } from "./week-info";

const FILTER_PARAMS = ["status", "channel", "label", "campaign", "kind"] as const;

function chosenOf(params: URLSearchParams): ChosenFilters {
  const status = params.get("status");
  return {
    status: GROUP_KEYS.find((group) => group === status) ?? null,
    channel: params.get("channel"),
    label: params.get("label"),
    campaign: params.get("campaign"),
    kind: params.get("kind"),
  };
}

const one = (id: string | null): readonly string[] => (id === null ? [] : [id]);
const filtersOf = (chosen: ChosenFilters): Filters => ({
  channels: one(chosen.channel),
  labels: one(chosen.label),
  campaigns: one(chosen.campaign),
  status: chosen.status,
  kinds: one(chosen.kind),
});

type SetParams = ReturnType<typeof useSearchParams>[1];

// The changes of the address: a step in the view or day, a change of filter, and no filter at all.
function writers(setParams: SetParams, view: View, date: string) {
  const write = (change: (next: URLSearchParams) => void) =>
    setParams(
      (now) => {
        const next = new URLSearchParams(now);
        change(next);
        return next;
      },
      { replace: true },
    );
  const choose = (next: ChosenFilters) =>
    write((now) => {
      for (const name of FILTER_PARAMS) {
        const value = next[name];
        if (value === null) now.delete(name);
        else now.set(name, value);
      }
    });
  return {
    go: (change: { view?: View; date?: string }) => {
      if (change.view !== undefined) setCalendarView(change.view);
      write((next) => {
        next.set("view", change.view ?? view);
        next.set("date", change.date ?? date);
      });
    },
    choose,
    clear: () => choose(NO_CHOICE),
  };
}

/** The screen's state: the view, the day and the filters live in the address; the items are the read of what they cover. */
export function useCalendar(workspace: string) {
  const [params, setParams] = useSearchParams();
  const prefs = useFormatPrefs();
  const zone = readZone();
  const userWeek = useWeekStart();
  const workspaceWeek = useWorkspaceWeek(workspace);
  const week = resolveWeek({ user: userWeek, workspace: workspaceWeek ?? null, locale: prefs.locale });
  const view = defaultView({
    url: params.get("view"),
    stored: readCalendarView(),
    width: window.innerWidth,
  });
  const date = dateOf(params.get("date"), zone);
  const chosen = chosenOf(params);
  const range = queryRange(view, date, week.firstDay, zone);
  // An event of the shell's stream asks for the range again through the read declared after it.
  const again = useRef(() => undefined as void);
  const live = useLiveEvents(() => again.current());
  const read = workspaceWeek === undefined ? null : calendarPath(workspace, range, filtersOf(chosen));
  const { state, behind, reload, refetch } = useCalendarItems(read);
  again.current = refetch;
  const shown = useShownItems(state, zone);
  const answered = state.status === "done" ? state.at : null;
  const changed = useChangeCount(shown.items, answered, read);
  const asOf = live.stale || behind ? answered : null;
  return {
    ...{ prefs, zone, week, view, date, chosen, state, asOf, changed, refetch },
    ...shown,
    reload,
    ...writers(setParams, view, date),
  };
}

function useShownItems(state: ItemsState, zone: string) {
  const items = useMemo(() => (state.status === "done" ? state.items : []), [state]);
  const byId = useMemo(() => new Map(items.map((found) => [found.variant_id, found])), [items]);
  // FullCalendar gets the id, the instant and the excerpt as plain text: never markup, a colour or a class. The card is
  // drawn from the item the id names.
  const events = useMemo(() => items.map((item) => eventOf(item, zone)), [items, zone]);
  const at = state.status === "done" ? state.at : undefined;
  return { items, byId, events, at };
}
