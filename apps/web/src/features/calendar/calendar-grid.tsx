import FullCalendar, { type CalendarRef, type EventInput } from "@fullcalendar/react";
import dayGridPlugin from "@fullcalendar/react/daygrid";
import interactionPlugin from "@fullcalendar/react/interaction";
import listPlugin from "@fullcalendar/react/list";
import arabic from "@fullcalendar/react/locales/ar";
import "@fullcalendar/react/skeleton.css";
import classicTheme from "@fullcalendar/react/themes/classic";
import "@fullcalendar/react/themes/classic/theme.css";
import timeGridPlugin from "@fullcalendar/react/timegrid";
import { useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useRef } from "react";
import type { LoadingShape } from "../../ui/loading-status";
import "./calendar.css";
import { FC_VIEW, type View } from "./query-range";
import { fcFirstDay } from "./week-info";

const PLUGINS = [dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin, classicTheme];
const LOCALES = [arabic];

export interface GridProps {
  view: View;
  /** The day shown, `YYYY-MM-DD`. */
  date: string;
  zone: string;
  /** The BCP 47 tag with the digits and the calendar spelled out. */
  tag: string;
  direction: "ltr" | "rtl";
  /** ISO weekday, 1 to 7. */
  firstDay: number;
  weekend: readonly number[];
  events: EventInput[];
  /** What an event shows: the card of the item the id names. */
  card: (id: string) => ReactNode;
  onOpen: (id: string) => void;
  /** A drop of an event on another day or time; `revert` puts the card back where it was. */
  onDrop?: (drop: { id: string; start: Date; revert: () => void }) => void;
  /** Whether an event may land on this time; a time that has passed is turned away. */
  allowDrop?: (start: Date) => boolean;
  /** A click on an empty cell; absent for a person who cannot plan posts. */
  onEmptyClick?: (at: Date) => void;
}

// Seven columns of 9rem, so the grid fits beside the side rail at 1280 px and wider. Posts at the same time sit side by side
// (`slotEventOverlap` off, https://fullcalendar.io/docs/slotEventOverlap): left to cascade, the third of three got about a
// fifth of a column and its excerpt clipped, side by side it gets a third. In rem, so larger text widens the columns too.
const DAY_GRID_MIN = "min-w-[63rem]";

const isoDay = (dow: number) => (dow === 0 ? 7 : dow);

export const LOADING_SHAPE: Record<View, LoadingShape> = {
  month: "month",
  week: "week",
  day: "rows",
  list: "rows",
};

// Each event says whether it can be dragged (`editable`); the length of a post is never changed by a drag. A click on an
// empty cell is listened to only when the page gave a handler for it.
const interactionOf = (props: GridProps) => ({
  eventDurationEditable: false,
  eventAllow: (drop: { start: Date }) => props.allowDrop?.(drop.start) ?? true,
  eventDrop: (info: { event: { id: string; start: Date | null }; revert: () => void }) => {
    const start = info.event.start;
    if (start === null) info.revert();
    else props.onDrop?.({ id: info.event.id, start, revert: info.revert });
  },
  ...(props.onEmptyClick === undefined
    ? {}
    : { dateClick: (info: { date: Date }) => props.onEmptyClick?.(info.date) }),
});

/** The four views over the events the page loaded. The library draws the grid; the cards and every word are ours. */
export function CalendarGrid(props: GridProps) {
  const { t } = useLingui();
  const ref = useRef<CalendarRef>(null);
  const { view, date } = props;
  useEffect(() => {
    ref.current?.getApi().changeView(FC_VIEW[view], date);
  }, [view, date]);
  const weekendClass = (info: { dow: number }) =>
    props.weekend.includes(isoDay(info.dow)) ? "calendar-weekend" : undefined;
  return (
    // The library gets no height of its own (`height="auto"`), so it has no scroll area inside the page; any sideways
    // overflow on a narrow screen scrolls in this region, which has a name and takes the keyboard.
    <section
      className="calendar-grid min-w-0 overflow-x-auto"
      data-testid="calendar-grid"
      dir={props.direction}
      aria-label={t({ id: "calendar.grid_label", message: "Calendar" })}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to take the keyboard to be scrolled
      tabIndex={0}
    >
      {/* The library's own minimum width for a day column is a premium feature. The month and week grids are seven
          columns, so this wrapper holds them to a readable width each and the region scrolls instead of squeezing them. */}
      <div className={view === "month" || view === "week" ? DAY_GRID_MIN : undefined}>
        <FullCalendar
          ref={ref}
          plugins={PLUGINS}
          locales={LOCALES}
          locale={props.tag}
          direction={props.direction}
          timeZone={props.zone}
          firstDay={fcFirstDay(props.firstDay)}
          initialView={FC_VIEW[view]}
          initialDate={date}
          headerToolbar={false}
          height="auto"
          events={props.events}
          displayEventTime={false}
          dayMaxEvents={3}
          slotEventOverlap={false}
          columnEventClass="overflow-y-clip"
          // The "+N more" link is text size by default; a touch target is at least 24 px high.
          rowMoreLinkClass="min-h-6 min-w-6"
          dayCellClass={weekendClass}
          dayLaneClass={weekendClass}
          dayHeaderClass={weekendClass}
          eventContent={(info) => props.card(info.event.id)}
          eventClick={(info) => props.onOpen(info.event.id)}
          {...interactionOf(props)}
        />
      </div>
    </section>
  );
}
