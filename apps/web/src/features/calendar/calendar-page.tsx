import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import type { ApiError } from "../../http/client";
import { formatDate, tagOf } from "../../i18n/i18n";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Banner } from "../../ui/banner";
import { Button } from "../../ui/button";
import { Chevron } from "../../ui/chevron";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { type LoadingShape, LoadingStatus } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { useNames } from "../posts/post-names";
import { refusalWords } from "../posts/post-words";
import type { CalendarItem } from "./calendar-data";
import { emptyCellSlot, headingOf, slotOf, stepOf, todayIn } from "./calendar-dates";
import { CalendarGrid, type GridProps as CalendarGridProps } from "./calendar-grid";
import { CalendarCard, CLOCK, LINK } from "./card";
import { useDragMove } from "./drag/use-drag-move";
import { CalendarFilters, isFiltered } from "./filters";
import { reasonWords } from "./move-reason";
import { VIEWS, type View } from "./query-range";
import { EmptySlotView, QuickView, RescheduleDialog } from "./quick-view";
import { useCalendar } from "./use-calendar";
import { useMoveMode } from "./use-move-mode";

type Go = (change: { view?: View; date?: string }) => void;

function Toolbar({
  view,
  date,
  zone,
  heading,
  onGo,
}: {
  view: View;
  date: string;
  zone: string;
  heading: string;
  onGo: Go;
}) {
  const { t } = useLingui();
  const names: Record<View, string> = {
    month: t({ id: "calendar.view.month", message: "Month" }),
    week: t({ id: "calendar.view.week", message: "Week" }),
    day: t({ id: "calendar.view.day", message: "Day" }),
    list: t({ id: "calendar.view.list", message: "List" }),
  };
  return (
    <div className="flex flex-wrap items-center gap-3" data-testid="calendar-toolbar">
      <Button data-testid="calendar-today" onPress={() => onGo({ date: todayIn(zone) })}>
        <Trans id="calendar.today">Today</Trans>
      </Button>
      <Button
        data-testid="calendar-previous"
        aria-label={t({ id: "calendar.previous", message: "Previous" })}
        onPress={() => onGo({ date: stepOf(view, date, -1) })}
      >
        <Chevron dir="previous" />
      </Button>
      <Button
        data-testid="calendar-next"
        aria-label={t({ id: "calendar.next", message: "Next" })}
        onPress={() => onGo({ date: stepOf(view, date, 1) })}
      >
        <Chevron dir="next" />
      </Button>
      <h2 className="font-heading text-xl" data-testid="calendar-heading" aria-live="polite">
        {heading}
      </h2>
      <fieldset className="flex min-w-0 flex-wrap gap-2">
        <legend className="sr-only">{t({ id: "calendar.views", message: "View" })}</legend>
        {VIEWS.map((one) => (
          <Button
            key={one}
            data-testid={`calendar-view-${one}`}
            aria-pressed={view === one}
            className="aria-pressed:ring-2 aria-pressed:ring-focus"
            onPress={() => onGo({ view: one })}
          >
            {names[one]}
          </Button>
        ))}
      </fieldset>
    </div>
  );
}

// A click on an empty cell opens the two things to do with free time; a keyboard has no cell to click, so the same two
// are links beside the grid: a new post at 09:00 of the day shown, and the queue editor. A day that has passed opens the
// composer with no time.
function SlotActions({ workspace, date, zone }: { workspace: string; date: string; zone: string }) {
  const at = slotOf(date, zone, Date.now());
  return (
    <p className="flex flex-wrap gap-5" data-testid="calendar-slot-actions">
      <Link
        data-testid="calendar-new-here"
        className={LINK}
        to={`/w/${workspace}/posts/new${at === null ? "" : `?date=${encodeURIComponent(at)}`}`}
      >
        <Trans id="calendar.new_here">New post here</Trans>
      </Link>
      <Link data-testid="calendar-add-slot" className={LINK} to={`/w/${workspace}/queues`}>
        <Trans id="calendar.add_slot">Add queue slot</Trans>
      </Link>
    </p>
  );
}

function Empty({ filtered, canEdit, onClear }: { filtered: boolean; canEdit: boolean; onClear: () => void }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { ws = "" } = useParams();
  if (filtered) {
    return (
      <EmptyState
        kind="filtered-out"
        title={<Trans id="calendar.empty.filtered">No posts match these filters</Trans>}
        onClearFilters={onClear}
      />
    );
  }
  return (
    <EmptyState
      kind="first-use"
      title={<Trans id="calendar.empty.title">Nothing is scheduled for these days</Trans>}
      {...(canEdit
        ? {
            action: {
              label: t({ id: "calendar.empty.action", message: "New post" }),
              onPress: () => void navigate(`/w/${ws}/posts/new`),
              testId: "calendar-empty-new",
            },
          }
        : {})}
    >
      <Trans id="calendar.empty.body">Schedule a post and it appears here, on its day.</Trans>
      {canEdit ? (
        <Link data-testid="calendar-empty-queues" className={`${LINK} ms-1`} to={`/w/${ws}/queues`}>
          <Trans id="calendar.empty.queues">Or set up a queue to fill free times.</Trans>
        </Link>
      ) : null}
    </EmptyState>
  );
}

// The library lays its columns out a second time a moment after it first draws, so the grid waits two frames before it is
// shown; the person sees its blocks until then, and nothing visible moves.
function useSettled(ready: boolean): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!ready) {
      setSettled(false);
      return;
    }
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setSettled(true));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [ready]);
  return settled;
}

const LOADING_SHAPE: Record<View, LoadingShape> = { month: "month", week: "week", day: "rows", list: "rows" };

// The region is as tall as a first view of the grid and nothing sits below it, so nothing moves when the grid replaces it.
function GridArea(props: Parameters<typeof Grid>[0]) {
  const { state, reload, view } = props.c;
  const settled = useSettled(state.status === "done");
  return (
    <div className="relative min-w-0">
      {settled || state.status === "failed" ? null : (
        <LoadingStatus
          shape={LOADING_SHAPE[view]}
          label={<Trans id="calendar.loading">Loading the calendar</Trans>}
          retry={reload}
          reserve="min-h-[40rem]"
        />
      )}
      {state.status === "done" ? (
        <div className={settled ? undefined : "invisible absolute inset-x-0 top-0"}>
          <Grid {...props} />
        </div>
      ) : null}
    </div>
  );
}

function Notes({ c, canEdit }: { c: ReturnType<typeof useCalendar>; canEdit: boolean }) {
  const { state } = c;
  if (state.status === "loading") return null;
  if (state.status === "failed") {
    const forbidden = state.error.state === "forbidden";
    return (
      <ErrorPanel
        focusOnMount
        error={state.error}
        what={
          forbidden ? (
            <Trans id="calendar.forbidden.what">You cannot see this calendar</Trans>
          ) : (
            <Trans id="calendar.load.what">We could not load the calendar</Trans>
          )
        }
        meaning={
          forbidden ? (
            <Trans id="calendar.forbidden.meaning">
              Your role does not include posts. Ask an admin of this workspace.
            </Trans>
          ) : (
            <Trans id="calendar.load.meaning">Nothing was changed. Try again.</Trans>
          )
        }
        onRetry={c.reload}
      />
    );
  }
  return (
    <>
      {state.truncated ? (
        <Banner tone="attention">
          <Trans id="calendar.truncated">
            Only the first 1000 posts of these days are shown. Choose fewer days or a filter to see the rest.
          </Trans>
        </Banner>
      ) : null}
      {state.items.length === 0 ? (
        <Empty filtered={isFiltered(c.chosen)} canEdit={canEdit} onClear={c.clear} />
      ) : null}
    </>
  );
}

// Shown while updates are paused: the screen is the last answer, and says how old it is.
function AsOf({ at, zone }: { at: Date; zone: string }) {
  const clock = formatDate(at, useFormatPrefs(), zone, CLOCK);
  return (
    <Banner tone="attention">
      <span data-testid="calendar-as-of">
        <Trans id="calendar.as_of">Live updates are paused. This is the calendar as of {clock}.</Trans>
      </span>
    </Banner>
  );
}

// A move with the keyboard that the server refused: its reason in words, and nothing changed.
function MoveRefusal({ error }: { error: ApiError }) {
  const { t } = useLingui();
  const words = refusalWords(error);
  const said = reasonWords(error.details?.reason, t);
  return (
    <div data-testid="move-refusal">
      <ErrorPanel error={error} what={said ?? words.what} meaning={words.meaning} />
    </div>
  );
}

// The grid with a card, drawn from the item an event names, in each of its places.
function Grid({
  c,
  names,
  onOpen,
  movingId,
  drag,
}: {
  c: ReturnType<typeof useCalendar>;
  names: ReturnType<typeof useNames>;
  onOpen: (id: string) => void;
  movingId: string | null;
  drag: Pick<CalendarGridProps, "onDrop" | "allowDrop" | "onEmptyClick">;
}) {
  return (
    <CalendarGrid
      view={c.view}
      date={c.date}
      zone={c.zone}
      tag={tagOf(c.prefs)}
      direction={c.prefs.locale === "ar" ? "rtl" : "ltr"}
      firstDay={c.week.firstDay}
      weekend={c.week.weekend}
      events={c.events}
      card={(id) => {
        const found = c.byId.get(id);
        if (found === undefined) return null;
        const named = names(found.channel_id);
        return (
          <CalendarCard
            item={found}
            channel={named.channel}
            provider={named.provider}
            reconnect={named.row?.actions.includes("reconnect") ?? false}
            zone={c.zone}
            moving={found.variant_id === movingId}
          />
        );
      }}
      onOpen={onOpen}
      {...drag}
    />
  );
}

// What the grid is told of a drop and of a click on an empty cell; only a person who plans posts gets the click.
function gridDrag(
  c: ReturnType<typeof useCalendar>,
  drag: ReturnType<typeof useDragMove>,
  onEmpty: ((empty: { slot: string | null }) => void) | null,
): Pick<CalendarGridProps, "onDrop" | "allowDrop" | "onEmptyClick"> {
  return {
    onDrop: (drop) => void drag.onDrop(drop),
    allowDrop: drag.allowDrop,
    ...(onEmpty === null
      ? {}
      : { onEmptyClick: (at: Date) => onEmpty({ slot: emptyCellSlot(c.view, at, c.zone, Date.now()) }) }),
  };
}

function Screen({ workspace }: { workspace: string }) {
  const c = useCalendar(workspace);
  const names = useNames(workspace);
  const canEdit = useCanEditPosts(workspace);
  const [open, setOpen] = useState<string | null>(null);
  const changed = c.changed;
  const drag = useDragMove({
    workspace,
    byId: c.byId,
    view: c.view,
    zone: c.zone,
    onMoved: c.refetch,
  });
  const move = useMoveMode({
    workspace,
    byId: c.byId,
    rtl: c.prefs.locale === "ar",
    onMoved: c.refetch,
    onConfirm: drag.ask,
  });
  const [empty, setEmpty] = useState<{ slot: string | null } | null>(null);
  const opened = open === null ? undefined : c.byId.get(open);
  const kinds = [...new Set(c.items.map((found) => found.author_kind))].sort();
  return (
    <section className="flex min-w-0 flex-col gap-4" data-testid="calendar-page" data-view={c.view}>
      <h1 className="font-heading text-2xl">
        <Trans id="calendar.title">Calendar</Trans>
      </h1>
      <Toolbar
        view={c.view}
        date={c.date}
        zone={c.zone}
        heading={headingOf(c.view, c.date, c.prefs, c.week.firstDay)}
        onGo={c.go}
      />
      <CalendarFilters workspace={workspace} chosen={c.chosen} kinds={kinds} onChange={c.choose} />
      {canEdit ? <SlotActions workspace={workspace} date={c.date} zone={c.zone} /> : null}
      {c.asOf === null ? null : <AsOf at={c.asOf} zone={c.zone} />}
      <p role="status" className="sr-only" data-testid="calendar-changes">
        {changed === 0 ? null : (
          <Trans id="calendar.changed">The calendar was updated: {changed} changed.</Trans>
        )}
      </p>
      <Notes c={c} canEdit={canEdit} />
      <p role="status" data-testid="move-live" className="sr-only">
        {move.message}
      </p>
      {move.failure === null ? null : <MoveRefusal error={move.failure} />}
      {drag.failure === null ? null : <MoveRefusal error={drag.failure} />}
      <GridArea
        c={c}
        names={names}
        onOpen={setOpen}
        movingId={move.movingId}
        drag={gridDrag(c, drag, canEdit ? setEmpty : null)}
      />
      <Overlays
        workspace={workspace}
        c={c}
        names={names}
        drag={drag}
        empty={empty}
        onEmptyClose={() => setEmpty(null)}
        opened={opened}
        onOpenClose={() => setOpen(null)}
      />
    </section>
  );
}

// The dialogs over the grid: the quick view of a post, the form a drop that did not work opens, and the empty cell's.
function Overlays(props: {
  workspace: string;
  c: ReturnType<typeof useCalendar>;
  names: ReturnType<typeof useNames>;
  drag: ReturnType<typeof useDragMove>;
  empty: { slot: string | null } | null;
  onEmptyClose: () => void;
  opened: CalendarItem | undefined;
  onOpenClose: () => void;
}) {
  const { workspace, c, names, drag, empty, opened } = props;
  return (
    <>
      {drag.picking === null ? null : (
        <RescheduleDialog
          workspace={workspace}
          item={drag.picking.item}
          start={drag.picking.start}
          onClose={drag.closePicking}
          onMoved={c.refetch}
        />
      )}
      {empty === null ? null : (
        <EmptySlotView workspace={workspace} slot={empty.slot} onClose={props.onEmptyClose} />
      )}
      {opened === undefined ? null : (
        <QuickView
          workspace={workspace}
          item={opened}
          channel={names(opened.channel_id).channel}
          provider={names(opened.channel_id).provider}
          reconnect={names(opened.channel_id).row?.actions.includes("reconnect") ?? false}
          zone={c.zone}
          onClose={props.onOpenClose}
          onMoved={c.refetch}
        />
      )}
    </>
  );
}

export function CalendarPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  // Keyed by the workspace, so nothing of one workspace survives on the next.
  return <Screen key={ws} workspace={ws} />;
}
