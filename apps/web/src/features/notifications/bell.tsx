import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { Dialog, DialogTrigger, Popover } from "react-aria-components";
import { Link } from "react-router";
import { readZone } from "../../account/prefs";
import { formatNumber } from "../../i18n/i18n";
import { useLiveStream } from "../../live/live-stream";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { Icon } from "../../ui/icon";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { Named } from "../../ui/tooltip";
import { NoticeItem, type Shown, useMarkAllState, useMarkedSummary, useSentence } from "./notice-items";
import { shownOf, useMarkRead, useNotices, useRefreshOnNotice, useUnreadCount } from "./use-notices";

const PANEL = 10;
const ANNOUNCED_MS = 3_000;

const LARGEST_SHOWN = 99;
const countText = (unread: number, prefs: ReturnType<typeof useFormatPrefs>) =>
  unread > LARGEST_SHOWN ? `${formatNumber(LARGEST_SHOWN, prefs)}+` : formatNumber(unread, prefs);

// The number lies over the bell's corner and takes no room, so that a button with it is as wide as one without.
function Count({ text }: { text: string }) {
  return (
    <span data-testid="bell-count" aria-hidden="true" className="absolute top-0 end-0 text-sm">
      {text === "" ? null : (
        <span className="flex min-w-5 items-center justify-center rounded-full border border-border-control bg-highlight px-1 font-medium text-text leading-none py-0.5">
          <DirText dir="ltr">{text}</DirText>
        </span>
      )}
    </span>
  );
}

// A new item is announced once, by a region that exists before its text does.
function useAnnouncement(unread: number | null): string {
  const { t } = useLingui();
  const [said, setSaid] = useState("");
  const before = useRef<number | null>(null);
  useEffect(() => {
    if (before.current !== null && unread !== null && unread > before.current) {
      setSaid(t({ id: "notices.bell.new", message: "You have a new notification." }));
    }
    if (unread !== null) before.current = unread;
  }, [unread, t]);
  // The text is taken away once it has been read out, so the next one is a change a screen reader announces again.
  useEffect(() => {
    if (said === "") return;
    const timer = setTimeout(() => setSaid(""), ANNOUNCED_MS);
    return () => clearTimeout(timer);
  }, [said]);
  return said;
}

function Paused({ asOf }: { asOf: Date | undefined }) {
  return (
    <p data-testid="bell-paused" role="status">
      {asOf === undefined ? (
        <Trans id="notices.paused_unknown">Live updates paused. Reconnecting.</Trans>
      ) : (
        <Trans id="notices.paused">
          Live updates paused, showing data as of <LocalizedDateTime value={asOf} timeZone={readZone()} />.
          Reconnecting.
        </Trans>
      )}
    </p>
  );
}

function Items({
  ws,
  list,
  marking,
  close,
}: {
  ws: string;
  list: ReturnType<typeof useNotices>;
  marking: ReturnType<typeof useMarkRead>;
  close: () => void;
}) {
  const sentence = useSentence();
  const { state } = list;
  if (state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="notices.loading">Loading your notices</Trans>}
        retry={list.retry}
      />
    );
  }
  if (state.status === "failed") {
    return (
      <div className="flex flex-col items-start gap-3">
        <ErrorPanel
          what={<Trans id="notices.failed.what">We could not load your notices</Trans>}
          error={state.error}
        />
        <Button data-testid="bell-retry" onPress={list.retry}>
          <Trans id="channels.hub.retry">Try again</Trans>
        </Button>
      </div>
    );
  }
  if (state.rows.length === 0) {
    return (
      <p data-testid="bell-empty">
        <Trans id="notices.empty.title">You are all caught up</Trans>
      </p>
    );
  }
  return (
    <ul className="flex max-h-96 flex-col gap-3 overflow-y-auto">
      {state.rows.map((notice) => (
        <NoticeItem
          key={notice.id}
          notice={notice}
          ws={ws}
          sentence={sentence}
          busy={marking.busy.has(notice.id)}
          onMarkRead={(one) => void marking.markOne(one.id)}
          onFollow={close}
        />
      ))}
    </ul>
  );
}

function Footer({
  ws,
  unread,
  shown,
  marking,
  close,
}: {
  ws: string;
  unread: number | null;
  shown: Shown | undefined;
  marking: ReturnType<typeof useMarkRead>;
  close: () => void;
}) {
  const done = useMarkedSummary(marking.changed);
  const { unavailable, reason } = useMarkAllState(unread, shown);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        data-testid="bell-read-all"
        busy={marking.busy.has("all")}
        aria-disabled={unavailable}
        {...(reason === undefined ? {} : { reason })}
        onPress={() => void (shown && marking.markAll(shown))}
      >
        <Trans id="notices.mark_all">Mark all as read</Trans>
      </Button>
      <Link
        to={`/w/${ws}/notifications`}
        onClick={close}
        data-testid="bell-all"
        className="min-h-6 pointer-coarse:min-h-11 link-alone"
      >
        <Trans id="notices.see_all">See all notifications</Trans>
      </Link>
      <span role="status" data-testid="bell-marked">
        {done}
      </span>
      {marking.failed ? (
        <ErrorPanel
          what={<Trans id="notices.mark_failed.what">We could not mark your notices as read</Trans>}
          error={marking.failed}
        />
      ) : null}
    </div>
  );
}

/**
 * The bell of the top bar: the count of unread items from the server, and a panel of the newest ones, each with its next
 * step. A new notification of the stream refreshes both; a role with no stream reads again when the panel opens and when
 * the window returns. Nothing changes on screen before the server has answered.
 */
export function NotificationBell({ ws }: { ws: string }) {
  const { t } = useLingui();
  const live = useLiveStream();
  const [open, setOpen] = useState(false);
  const count = useUnreadCount(ws);
  const list = useNotices(ws, PANEL, open);
  const marking = useMarkRead(ws, () => {
    count.refresh();
    list.refresh();
  });
  const refreshAll = () => {
    count.refresh();
    list.refresh();
  };
  const streaming = useRefreshOnNotice(refreshAll);
  const { unread } = count;
  useEffect(() => {
    if (streaming) return;
    window.addEventListener("focus", refreshAll);
    return () => window.removeEventListener("focus", refreshAll);
  });
  const announcement = useAnnouncement(unread);
  const prefs = useFormatPrefs();
  const shown = countText(unread ?? 0, prefs);
  const label =
    unread === null || unread === 0
      ? t({ id: "notices.bell.none", message: "Notifications" })
      : t({ id: "notices.bell.label", message: `Notifications ${shown} unread` });
  const asOf = list.state.status === "ready" ? list.state.asOf : undefined;
  return (
    <>
      <DialogTrigger
        isOpen={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) count.refresh();
        }}
      >
        <Named name={t({ id: "notices.title", message: "Notifications" })}>
          <Button data-testid="bell" aria-label={label} alone className="relative">
            <Icon name="notifications" />
            <Count text={unread ? shown : ""} />
          </Button>
        </Named>
        <Popover className="max-w-[min(32rem,calc(100vw-2rem))] rounded-md border border-border bg-surface p-5 shadow-lg">
          <Dialog
            aria-label={t({ id: "notices.title", message: "Notifications" })}
            className="flex flex-col gap-3 outline-none"
          >
            {live.enabled && live.stale ? <Paused asOf={asOf} /> : null}
            <Items ws={ws} list={list} marking={marking} close={() => setOpen(false)} />
            <Footer
              ws={ws}
              unread={unread}
              shown={shownOf(list.state)}
              marking={marking}
              close={() => setOpen(false)}
            />
          </Dialog>
        </Popover>
      </DialogTrigger>
      <span role="status" data-testid="bell-live" className="sr-only">
        {announcement}
      </span>
    </>
  );
}
