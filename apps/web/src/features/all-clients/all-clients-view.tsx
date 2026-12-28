import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Navigate, NavLink, useLocation, useParams } from "react-router";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import type { ListState } from "./all-clients-data";

const TAB =
  "inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-link underline aria-[current=page]:font-medium";

/** The heading of an all-clients screen and the way between the four of them. */
export function AllClientsFrame({ title, children }: { title: ReactNode; children: ReactNode }) {
  const { org = "" } = useParams();
  const { t } = useLingui();
  return (
    <div className="flex flex-col gap-5">
      <h1 tabIndex={-1} className="font-heading text-2xl outline-none">
        {title}
      </h1>
      <nav
        aria-label={t({ id: "all_clients.nav", message: "All clients views" })}
        className="flex flex-wrap gap-x-5 gap-y-1"
      >
        <NavLink to={`/o/${org}`} end className={TAB}>
          <Trans id="all_clients.nav.clients">Clients</Trans>
        </NavLink>
        <NavLink to={`/o/${org}/calendar`} className={TAB}>
          <Trans id="all_clients.nav.calendar">Calendar</Trans>
        </NavLink>
        <NavLink to={`/o/${org}/approvals`} className={TAB}>
          <Trans id="all_clients.nav.approvals">Approvals</Trans>
        </NavLink>
        <NavLink to={`/o/${org}/channels`} className={TAB}>
          <Trans id="all_clients.nav.channels">Channels</Trans>
        </NavLink>
      </nav>
      {children}
    </div>
  );
}

const HOME = /^\/w\/[^/]+$/;

// A person the start page landed here goes on to their workspace; anyone else gets the page that does not exist.
function Missing() {
  const { state } = useLocation() as { state: { home?: unknown } | null };
  const home = state?.home;
  return typeof home === "string" && HOME.test(home) ? <Navigate to={home} replace /> : <NotFoundPage />;
}

/**
 * What every paged list shows around its rows: loading, the failed read (a screen the person may not reach is the page
 * that does not exist), the empty answer and "Show more". The rows are drawn by `children`.
 */
export function ListBody<T>({
  state,
  what,
  loading,
  empty,
  retry,
  showMore,
  children,
}: {
  state: ListState<T>;
  what: ReactNode;
  loading: ReactNode;
  empty: ReactNode;
  retry: () => void;
  showMore: () => void;
  children: (rows: T[]) => ReactNode;
}) {
  if (state.status === "loading")
    return <LoadingStatus shape="rows" label={loading} retry={retry} reserve="min-h-24" />;
  if (state.status === "failed") {
    if (state.error.state === "not_found") return <Missing />;
    if (state.error.state === "forbidden") return <ForbiddenPage />;
    return <ErrorPanel focusOnMount error={state.error} what={what} onRetry={retry} />;
  }
  if (state.rows.length === 0) return empty;
  return (
    <>
      {children(state.rows)}
      {state.more === "failed" ? (
        <p role="alert" data-testid="all-clients-more-error">
          <Trans id="all_clients.more_failed">
            We could not load more. The rows above are still current. Try again.
          </Trans>
        </p>
      ) : null}
      {state.next === null ? null : (
        <div ref={keepPlace}>
          <Button data-testid="all-clients-more" busy={state.more === "busy"} onPress={showMore}>
            <Trans id="all_clients.more">Show more</Trans>
          </Button>
        </div>
      )}
    </>
  );
}

/** The colour of a client as a dot; a client with none shows no dot. */
export function ClientDot({ colour }: { colour: string | null }) {
  if (colour === null) return null;
  return (
    <span
      aria-hidden="true"
      className="inline-block size-3 shrink-0 rounded-full"
      style={{ backgroundColor: colour }}
    />
  );
}
