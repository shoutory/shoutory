import type { EventInput } from "@fullcalendar/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ShareCalendar, type ShareCalendarItem, shareCalendar } from "@shoutory/core/portal/share-view";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Temporal } from "temporal-polyfill";
import { ApiError, request } from "../../http/client";
import { tagOf } from "../../i18n/i18n";
import { OfflineBanner } from "../../shell/offline-banner";
import { BrandMark } from "../../ui/brand";
import { Button } from "../../ui/button";
import { Chevron } from "../../ui/chevron";
import { EmptyState } from "../../ui/empty-state";
import { LoadingStatus, useSettled } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { Named } from "../../ui/tooltip";
import { headingOf, stepOf, todayIn } from "../calendar/calendar-dates";
import { CalendarGrid, type GridProps, LOADING_SHAPE } from "../calendar/calendar-grid";
import { endOf } from "../calendar/drag/drop-target";
import { queryRange, type View } from "../calendar/query-range";
import { localeWeek } from "../calendar/week-info";
import { ShareGate } from "./share-gate";
import { useShareOpen } from "./use-share-open";

const VIEWS_SHOWN = ["week", "month", "list"] as const satisfies readonly View[];
// The server keeps a range to 62 days; a view is at most 42, and a day more on each side covers the zone offsets.
const PAD_DAYS = 1;

const pathFor = (view: View, date: string, firstDay: number, zone: string) => {
  const { from, to } = queryRange(view, date, firstDay, zone);
  const pad = (iso: string, days: number) =>
    Temporal.Instant.from(iso)
      .add({ hours: days * 24 })
      .toString();
  const query = new URLSearchParams({ from: pad(from, -PAD_DAYS), to: pad(to, PAD_DAYS) });
  return `/api/share/calendar?${query.toString()}`;
};

// The grid shows the post's own wall time as if it were UTC, so its card ends at the hour or at midnight of that day.
const eventOf = (item: ShareCalendarItem): EventInput => ({
  id: String(item.ref),
  // Written as an instant, which is what the grid reads to open at its first post.
  start: `${item.local_due}Z`,
  end: endOf(`${item.local_due}Z`, "UTC"),
  allDay: false,
  title: item.excerpt ?? item.channel_name,
});

function Card({ item }: { item: ShareCalendarItem }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 overflow-hidden px-1 text-sm" data-testid="share-card">
      <span className="truncate font-semibold">{item.channel_name}</span>
      {item.excerpt ? <span className="truncate">{item.excerpt}</span> : null}
      <span className="text-text-muted">
        {item.status === "published" ? (
          <Trans id="share.status.published">Published</Trans>
        ) : (
          <Trans id="share.status.scheduled">Scheduled</Trans>
        )}
        {item.due_tz ? ` · ${item.due_tz}` : null}
      </span>
    </div>
  );
}

function Toolbar({
  view,
  heading,
  onGo,
}: {
  view: View;
  heading: string;
  onGo: (change: { view?: View; step?: 1 | -1; today?: true }) => void;
}) {
  const { t } = useLingui();
  const names: Partial<Record<View, string>> = {
    week: t({ id: "calendar.view.week", message: "Week" }),
    month: t({ id: "calendar.view.month", message: "Month" }),
    list: t({ id: "calendar.view.list", message: "List" }),
  };
  return (
    <div className="flex flex-wrap items-center gap-3" data-testid="share-toolbar">
      <Button onPress={() => onGo({ today: true })}>
        <Trans id="calendar.today">Today</Trans>
      </Button>
      <Named name={t({ id: "calendar.previous", message: "Previous" })}>
        <Button
          alone
          aria-label={t({ id: "calendar.previous", message: "Previous" })}
          onPress={() => onGo({ step: -1 })}
        >
          <Chevron dir="previous" />
        </Button>
      </Named>
      <Named name={t({ id: "calendar.next", message: "Next" })}>
        <Button
          alone
          aria-label={t({ id: "calendar.next", message: "Next" })}
          onPress={() => onGo({ step: 1 })}
        >
          <Chevron dir="next" />
        </Button>
      </Named>
      <h2 className="font-heading text-xl" aria-live="polite">
        {heading}
      </h2>
      <fieldset className="flex min-w-0 flex-wrap gap-2">
        <legend className="sr-only">{t({ id: "calendar.views", message: "View" })}</legend>
        {VIEWS_SHOWN.map((one) => (
          <Button key={one} aria-pressed={view === one} onPress={() => onGo({ view: one })}>
            {names[one]}
          </Button>
        ))}
      </fieldset>
    </div>
  );
}

function useShareItems(path: string, onEnded: () => void) {
  const [answer, setAnswer] = useState<ShareCalendar | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    void version;
    request(shareCalendar, path).then(
      (read) => current && setAnswer(read),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (!current) return;
        if (error.state === "session_expired") onEnded();
        else setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [path, version, onEnded]);
  const reset = () => {
    setAnswer(null);
    setFailed(false);
  };
  return {
    items: answer?.items ?? null,
    truncated: answer?.truncated === true,
    failed,
    reset,
    reload: () => setVersion((now) => now + 1),
  };
}

// The placeholder is as tall as a first view of the grid and the grid waits two frames behind it, so the library's second
// layout happens out of sight and the note below the grid arrives after it.
function GridArea(props: { loaded: boolean; view: View; reload: () => void; grid: GridProps }) {
  const settled = useSettled(props.loaded);
  return (
    <div className="relative min-w-0">
      {settled ? null : (
        <LoadingStatus
          shape={LOADING_SHAPE[props.view]}
          label={<Trans id="system.loading">Loading</Trans>}
          retry={props.reload}
          reserve="min-h-[40rem]"
        />
      )}
      {props.loaded ? (
        <div className={settled ? undefined : "invisible absolute inset-x-0 top-0"}>
          <CalendarGrid {...props.grid} />
        </div>
      ) : null}
    </div>
  );
}

function Screen({ onEnded }: { onEnded: () => void }) {
  const prefs = useFormatPrefs();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const week = useMemo(() => localeWeek(prefs.locale), [prefs.locale]);
  const [view, setView] = useState<View>("week");
  const [date, setDate] = useState(() => todayIn(zone));
  const { items, truncated, failed, reset, reload } = useShareItems(
    pathFor(view, date, week.firstDay, zone),
    onEnded,
  );
  const byId = useMemo(() => new Map((items ?? []).map((item) => [String(item.ref), item])), [items]);
  const events = useMemo(() => (items ?? []).map(eventOf), [items]);
  const go = (change: { view?: View; step?: 1 | -1; today?: true }) => {
    reset();
    if (change.view) setView(change.view);
    if (change.step) setDate(stepOf(view, date, change.step));
    if (change.today) setDate(todayIn(zone));
  };
  return (
    <main id="main" className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-5 py-8">
      <OfflineBanner />
      <BrandMark fallback="Shoutory" />
      <h1 className="font-heading text-2xl">
        <Trans id="share.heading.calendar">Planned posts</Trans>
      </h1>
      <Toolbar view={view} heading={headingOf(view, date, prefs, week.firstDay)} onGo={go} />
      {failed ? (
        <div className="flex flex-col gap-3" role="alert">
          <p>
            <Trans id="share.failed">We could not load this page. Try again.</Trans>
          </p>
          <div>
            <Button onPress={() => go({})}>
              <Trans id="share.retry">Try again</Trans>
            </Button>
          </div>
        </div>
      ) : items !== null && items.length === 0 ? (
        <EmptyState
          kind="cleared"
          title={<Trans id="share.empty">No posts are planned in this period</Trans>}
        />
      ) : (
        <GridArea
          loaded={items !== null}
          view={view}
          reload={reload}
          grid={{
            view,
            date,
            zone: "UTC",
            tag: tagOf(prefs),
            direction: prefs.locale === "ar" ? "rtl" : "ltr",
            firstDay: week.firstDay,
            weekend: week.weekend,
            events,
            card: (id) => {
              const item = byId.get(id);
              return item ? <Card item={item} /> : null;
            },
            onOpen: () => undefined,
          }}
        />
      )}
      {truncated ? (
        <p role="status" data-testid="share-truncated">
          <Trans id="share.truncated">Only the first 1000 posts of this period are shown.</Trans>
        </p>
      ) : null}
    </main>
  );
}

export function ShareCalendarPage() {
  const probeNow = useCallback(async () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const day = todayIn(zone);
    await request(shareCalendar, pathFor("list", day, 1, zone));
  }, []);
  const share = useShareOpen("calendar", probeNow);
  const { setPhase } = share;
  const ended = useCallback(() => setPhase("dead"), [setPhase]);
  return (
    <ShareGate share={share} kind="calendar">
      <Screen onEnded={ended} />
    </ShareGate>
  );
}
