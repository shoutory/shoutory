import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link, useParams, useRevalidator } from "react-router";
import { type ZodType, z } from "zod";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { useAction } from "../../auth/auth-frame";
import { ApiError, keyedPost, outcomeUnknown, request } from "../../http/client";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { useSignIn } from "../../session/use-sign-in";
import { isUnknownWorkspace, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { DirText, isolate } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime } from "../../ui/localized";
import { accepted, EffectButton, LINK } from "./post-effects";

const comingSchema = z.object({
  post_id: z.string(),
  due_at: z.string(),
  held: z.boolean(),
  missed: z.boolean(),
  awaits_approval: z.boolean(),
  excerpt: z.string().nullable(),
});
const makers = z.array(z.object({ id: z.string(), name: z.string() }));
export const pageSchema = z.object({
  data: z.array(comingSchema),
  meta: z.object({ next_cursor: z.string().nullable(), series: makers, pools: makers, feeds: makers }),
});
type Page = z.infer<typeof pageSchema>;

function readPage<T>(schema: ZodType<T>, path: string): Promise<T> {
  return request(schema, path, { envelope: false });
}

// The first page, then the pages asked for, each added after the ones on screen.
function useComing(ws: string) {
  const path = `/api/v1/workspaces/${ws}/restore-hold?limit=200`;
  const loaded = useLoad<Page>(pageSchema, path, 0, readPage);
  const [more, setMore] = useState<"idle" | "busy" | ApiError>("idle");
  /** The row that takes focus: the first one the last page added, because Show more is gone. */
  const [focusId, setFocusId] = useState<string | null>(null);
  const showMore = async () => {
    const { state } = loaded;
    if (state.status !== "done" || state.data.meta.next_cursor === null) return;
    setMore("busy");
    try {
      const cursor = encodeURIComponent(state.data.meta.next_cursor);
      const next = await readPage(pageSchema, `${path}&cursor=${cursor}`);
      loaded.replace({ data: [...state.data.data, ...next.data], meta: next.meta });
      setMore("idle");
      if (next.meta.next_cursor === null) setFocusId(next.data[0]?.post_id ?? null);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setMore(error);
    }
  };
  return { ...loaded, more, showMore, focusId };
}
type Coming = ReturnType<typeof useComing>;

// Starting is said only once the server has answered and the banner's own read shows the hold gone.
function useStart(ws: string) {
  const revalidator = useRevalidator();
  const signIn = useSignIn();
  const [post] = useState(keyedPost);
  const [started, setStarted] = useState(false);
  const call = useAction(
    async () => {
      await post(accepted, `/api/v1/workspaces/${ws}/restore-hold/confirm`, {});
      await revalidator.revalidate();
      setStarted(true);
    },
    (error) => {
      if (error.state === "session_expired") signIn();
    },
  );
  return { call, started };
}

function ComingRow({ ws, row, focus }: { ws: string; row: Page["data"][number]; focus: boolean }) {
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (focus) link.current?.focus();
  }, [focus]);
  return (
    <Card as="li" data-testid="restore-post" className="flex flex-col items-start gap-1 wrap-anywhere">
      <Link
        ref={link}
        to={`/w/${ws}/posts/${row.post_id}`}
        className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center link-alone"
      >
        {row.excerpt ? <DirText>{row.excerpt}</DirText> : <Trans id="posts.row.no_text">No text yet</Trans>}
      </Link>
      <span className="text-sm">
        <LocalizedDateTime value={new Date(row.due_at)} timeZone={readZone()} />
      </span>
      {row.held ? (
        <span className="font-medium">
          <Trans id="posts.target.held_restore">Held after a restore</Trans>
        </span>
      ) : null}
      {row.missed ? (
        <span className="font-medium">
          <Trans id="posts.target.missed">Missed</Trans>
        </span>
      ) : null}
      {row.awaits_approval ? (
        <span className="font-medium">
          <Trans id="restore.awaits_approval">
            Awaiting approval: it does not go out until it is approved.
          </Trans>
        </span>
      ) : null}
    </Card>
  );
}

// Repeating posts, evergreen pools and feeds: each makes new posts that nobody has to schedule.
function Makers({ series, pools, feeds }: Page["meta"]) {
  if (series.length + pools.length + feeds.length === 0) return null;
  const each = (list: Page["meta"]["series"], text: (name: string) => ReactNode) =>
    list.map((one) => ({ id: one.id, text: text(isolate(one.name)) }));
  const rows = [
    ...each(series, (name) => <Trans id="restore.series.repeat">Repeating post: {name}</Trans>),
    ...each(pools, (name) => <Trans id="restore.series.pool">Evergreen pool: {name}</Trans>),
    ...each(feeds, (name) => <Trans id="restore.series.feed">Feed: {name}</Trans>),
  ];
  return (
    <section data-testid="restore-series" className="flex flex-col gap-2">
      <h2 className="font-heading text-xl">
        <Trans id="restore.series">What will keep making posts</Trans>
      </h2>
      <ul className="list-disc ps-5 wrap-anywhere">
        {rows.map((row) => (
          <li key={row.id}>{row.text}</li>
        ))}
      </ul>
    </section>
  );
}

function MoreRows({ more, showMore }: Pick<Coming, "more" | "showMore">) {
  return (
    <>
      {more instanceof ApiError ? (
        <ErrorPanel
          error={more}
          what={<Trans id="restore.more_failed.what">We could not load more posts</Trans>}
        />
      ) : null}
      <Button data-testid="restore-more" busy={more === "busy"} onPress={() => void showMore()}>
        <Trans id="restore.more">Show more</Trans>
      </Button>
    </>
  );
}

function ComingList({ ws, page, coming }: { ws: string; page: Page; coming: Coming }) {
  return (
    <>
      {page.data.length === 0 ? (
        <div data-testid="restore-empty">
          <EmptyState
            kind="cleared"
            title={<Trans id="restore.empty">No post is waiting to go out.</Trans>}
          />
        </div>
      ) : (
        <ul className="flex flex-col gap-3">
          {page.data.map((row) => (
            <ComingRow key={row.post_id} ws={ws} row={row} focus={row.post_id === coming.focusId} />
          ))}
        </ul>
      )}
      {page.meta.next_cursor === null ? null : <MoreRows more={coming.more} showMore={coming.showMore} />}
      <Makers {...page.meta} />
    </>
  );
}

function StartFailed({ error }: { error: ApiError }) {
  const lost = outcomeUnknown(error);
  return (
    <div data-testid="restore-failed">
      <ErrorPanel
        focusOnMount
        error={error}
        what={
          lost ? (
            <Trans id="restore.start.unknown.what">We could not tell whether posting started</Trans>
          ) : (
            <Trans id="restore.start.failed.what">Posting has not started</Trans>
          )
        }
        meaning={
          lost ? (
            <Trans id="restore.start.unknown.meaning">Reload this page before you try again.</Trans>
          ) : undefined
        }
      />
    </div>
  );
}

function ListFailed({ error, retry }: { error: ApiError; retry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <ErrorPanel
        error={error}
        what={<Trans id="restore.failed.what">We could not load the coming posts</Trans>}
      />
      <Button data-testid="restore-retry" onPress={retry}>
        <Trans id="posts.retry">Try again</Trans>
      </Button>
    </div>
  );
}

// A held post may have gone out: the person vouches for none of them by starting the rest.
function StartWords({ rows }: { rows: Page["data"] }) {
  if (rows.length === 0) return <Trans id="restore.start_empty">Start posting</Trans>;
  if (rows.some((row) => row.held)) return <Trans id="restore.start_others">Start posting the others</Trans>;
  return <Trans id="restore.start">None of these has gone out. Start posting</Trans>;
}

// The button answers for every post, so it is offered only once the last one is on the screen.
function Confirm({ page, start }: { page: Page; start: ReturnType<typeof useStart> }) {
  if (page.meta.next_cursor !== null) {
    return (
      <p data-testid="restore-more-follows">
        <Trans id="restore.more_follows">More posts follow. Show them all before you start.</Trans>
      </p>
    );
  }
  return (
    <div className="flex flex-col items-start gap-3">
      <EffectButton rank="primary" call={start.call} testId="restore-confirm">
        <StartWords rows={page.data} />
      </EffectButton>
      {start.call.failure ? <StartFailed error={start.call.failure} /> : null}
    </div>
  );
}

// What confirming does is said above the button, and the button waits for the list it answers for.
function Review({ ws, coming, start }: { ws: string; coming: Coming; start: ReturnType<typeof useStart> }) {
  const { state, reload } = coming;
  return (
    <>
      <p className="max-w-prose">
        <Trans id="restore.look_each">
          Look on each network for every post listed here, also one whose time has not come: it may have been
          sent early after the backup. If you find it there, open it and choose “It was posted” before you
          start.
        </Trans>
      </p>
      <p className="max-w-prose">
        <Trans id="restore.intro">
          Once you start, each post that is not held goes out at its time. A held post waits until you say
          what happened to it.
        </Trans>
      </p>
      {state.status === "loading" ? (
        <LoadingStatus
          shape="rows"
          label={<Trans id="restore.loading">Loading the coming posts</Trans>}
          retry={reload}
        />
      ) : null}
      {state.status === "failed" ? <ListFailed error={state.error} retry={reload} /> : null}
      {state.status === "done" ? (
        <>
          <ComingList ws={ws} page={state.data} coming={coming} />
          <Confirm page={state.data} start={start} />
        </>
      ) : null}
    </>
  );
}

// The button that was pressed is gone, so the focus moves to what it did.
function Started() {
  const said = useRef<HTMLParagraphElement>(null);
  useEffect(() => said.current?.focus(), []);
  return (
    <p ref={said} tabIndex={-1} data-testid="restore-started" role="status">
      <Trans id="restore.started">Posting has started.</Trans>
    </p>
  );
}

function Running({ ws, started }: { ws: string; started: boolean }) {
  return (
    <div className="flex flex-col items-start gap-3">
      {started ? (
        <Started />
      ) : (
        <p>
          <Trans id="restore.not_held">Posting is running. Nothing waits for your check.</Trans>
        </p>
      )}
      <Link to={`/w/${ws}/posts`} className={LINK}>
        <Trans id="today.recent.action">See all posts</Trans>
      </Link>
    </div>
  );
}

function ComingPosts({ ws }: { ws: string }) {
  const coming = useComing(ws);
  const start = useStart(ws);
  const shell = useShellData();
  const held = !("error" in shell) && shell.workspaces.some((one) => one.id === ws && one.restore_hold_at);
  if (coming.state.status === "failed" && coming.state.error.state === "forbidden") return <ForbiddenPage />;
  return (
    <div className="flex flex-col gap-5">
      <h1 className="font-heading text-2xl">
        <Trans id="restore.title">Coming posts</Trans>
      </h1>
      {held && !start.started ? (
        <Review ws={ws} coming={coming} start={start} />
      ) : (
        <Running ws={ws} started={start.started} />
      )}
    </div>
  );
}

export function RestoreHoldPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return <ComingPosts key={ws} ws={ws} />;
}
