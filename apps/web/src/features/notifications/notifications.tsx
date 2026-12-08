import { Trans } from "@lingui/react/macro";
import { useParams } from "react-router";
import type { ApiError } from "../../http/client";
import { NotFoundPage } from "../../pages/system-pages";
import { NotificationSettingsLink } from "../../settings/notifications";
import { isUnknownWorkspace, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { NoticeItem, type Shown, useMarkAllState, useMarkedSummary, useSentence } from "./notice-items";
import {
  type NoticeList,
  shownOf,
  useMarkRead,
  useNotices,
  useRefreshOnNotice,
  useUnreadCount,
} from "./use-notices";

const PAGE = 20;

function Failed({ error, retry }: { error: ApiError; retry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <ErrorPanel
        what={<Trans id="notices.failed.what">We could not load your notices</Trans>}
        meaning={<Trans id="notices.failed.meaning">Nothing was changed. Try again.</Trans>}
        error={error}
      />
      <Button data-testid="notices-retry" onPress={retry}>
        <Trans id="channels.hub.retry">Try again</Trans>
      </Button>
    </div>
  );
}

function Loaded({
  state,
  ws,
  loadMore,
  marking,
}: {
  state: Extract<NoticeList, { status: "ready" }>;
  ws: string;
  loadMore: () => void;
  marking: ReturnType<typeof useMarkRead>;
}) {
  const sentence = useSentence();
  if (state.rows.length === 0) {
    return (
      <EmptyState kind="cleared" title={<Trans id="notices.empty.title">You are all caught up</Trans>}>
        <Trans id="notices.empty.meaning">New notices about your channels and posts show here.</Trans>
      </EmptyState>
    );
  }
  return (
    <>
      <ul className="flex flex-col gap-3">
        {state.rows.map((notice) => (
          <NoticeItem
            key={notice.id}
            notice={notice}
            ws={ws}
            sentence={sentence}
            busy={marking.busy.has(notice.id)}
            onMarkRead={(one) => void marking.markOne(one.id)}
          />
        ))}
      </ul>
      {state.next === null ? null : (
        <div className="flex flex-col items-start gap-3">
          {state.more === "failed" ? (
            <p data-testid="notices-more-error" role="alert">
              <Trans id="notices.more_failed">
                We could not load older notices. The ones above are still current. Try again.
              </Trans>
            </p>
          ) : null}
          <Button data-testid="notices-more" busy={state.more === "busy"} onPress={loadMore}>
            <Trans id="notices.more">Show more</Trans>
          </Button>
        </div>
      )}
    </>
  );
}

// Marking everything read waits for the server, says how many items it changed, and leaves the list as it was when the
// server refuses.
function MarkAll({
  unread,
  shown,
  marking,
}: {
  unread: number | null;
  shown: Shown | undefined;
  marking: ReturnType<typeof useMarkRead>;
}) {
  const working = marking.busy.has("all");
  const done = useMarkedSummary(marking.changed);
  const { unavailable, reason } = useMarkAllState(unread, shown);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        data-testid="notices-read-all"
        busy={working}
        aria-disabled={unavailable}
        {...(reason === undefined ? {} : { reason })}
        onPress={() => void (shown && marking.markAll(shown))}
      >
        <Trans id="notices.mark_all">Mark all as read</Trans>
      </Button>
      <span role="status" data-testid="notices-marked">
        {done}
      </span>
      {marking.failed ? (
        <ErrorPanel
          what={<Trans id="notices.mark_failed.what">We could not mark your notices as read</Trans>}
          meaning={<Trans id="notices.mark_failed.meaning">Nothing was changed. Try again.</Trans>}
          error={marking.failed}
        />
      ) : null}
    </div>
  );
}

function Notices({ ws }: { ws: string }) {
  const { state, loadMore, retry, refresh } = useNotices(ws, PAGE);
  const count = useUnreadCount(ws);
  const marking = useMarkRead(ws, () => {
    refresh();
    count.refresh();
  });
  useRefreshOnNotice(() => {
    refresh();
    count.refresh();
  });
  const name = state.status === "ready" && state.rows.length === 0 ? "empty" : state.status;
  return (
    <div data-testid="notices-state" data-state={name} className="flex flex-col gap-5">
      <h1 className="font-heading text-2xl">
        <Trans id="notices.title">Notifications</Trans>
      </h1>
      <NotificationSettingsLink workspace={ws} />
      {state.status === "ready" && state.rows.length > 0 ? (
        <MarkAll unread={count.unread} shown={shownOf(state)} marking={marking} />
      ) : null}
      {state.status === "loading" ? (
        <LoadingStatus
          shape="rows"
          label={<Trans id="notices.loading">Loading your notices</Trans>}
          retry={retry}
        />
      ) : null}
      {state.status === "failed" ? <Failed error={state.error} retry={retry} /> : null}
      {state.status === "ready" ? (
        <Loaded state={state} ws={ws} loadMore={loadMore} marking={marking} />
      ) : null}
    </div>
  );
}

export function NotificationsPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return <Notices key={ws} ws={ws} />;
}
