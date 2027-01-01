import { Trans, useLingui } from "@lingui/react/macro";
import { POST_STATUSES } from "@shoutory/core/board";
import { useEffect, useRef, useState } from "react";
import { Checkbox } from "react-aria-components";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { ApiError, request } from "../../http/client";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { useSignIn } from "../../session/use-sign-in";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Box } from "../../ui/box";
import { Button, buttonLook } from "../../ui/button";
import { Card } from "../../ui/card";
import { DirText, isolate } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime, LocalizedNumber } from "../../ui/localized";
import { SearchBox } from "../../ui/search-box";
import { Select } from "../../ui/select";
import { StatusTag, TagRow } from "../../ui/tag";
import { dateOf } from "../channels/channel-facts";
import { LabelChip } from "../labels/label-chip";
import { NarrowFilters } from "../labels/narrow-filters";
import { BulkBar } from "./bulk-bar";
import { BulkResults } from "./bulk-results";
import { factsOfList, headlineOf, type ListRow, listRowSchema, needsAPerson, wordOf } from "./post-facts";
import { useNames } from "./post-names";
import { HeadlineTag } from "./post-tags";
import { HeadlineWord, LocaleTag, Summary, TargetLabel, UnscheduledMark } from "./post-words";
import { PostsExport } from "./posts-export";
import { type Bulk, useBulk } from "./use-bulk";

export const pageSchema = z.object({
  data: z.array(listRowSchema),
  meta: z.object({ next_cursor: z.string().nullable() }),
});
type Page = z.infer<typeof pageSchema>;

// What the list is narrowed to: a label and a campaign, and the words searched for (empty when it is not searched).
interface Narrowed {
  label: string | null;
  campaign: string | null;
  q: string;
}

// Needs attention has no server filter that covers a missed or media-held target, so it reads the newest posts in
// pages up to this bound and keeps the rows that need a person.
const ATTENTION_PAGE = 100;
const ATTENTION_PAGES = 5;
const STATUS_FILTERS = POST_STATUSES.filter((status) => status !== "needs_attention");
type Show = "all" | "attention" | (typeof STATUS_FILTERS)[number];

interface Ready {
  status: "ready";
  rows: ListRow[];
  /** When the rows were last read. */
  readAt: Date;
  next: string | null;
  more: "idle" | "busy" | "failed";
  /** How many posts Needs attention looked at when they did not end within the bound. */
  checked: number | null;
}
type ListState = { status: "loading" } | { status: "failed"; error: ApiError } | Ready;

const readPage = (ws: string, query: URLSearchParams) =>
  request(pageSchema, `/api/v1/workspaces/${ws}/posts${query.size > 0 ? `?${query}` : ""}`, {
    envelope: false,
  });

const showOf = (value: string | null): Show =>
  value === "attention" || (STATUS_FILTERS as readonly string[]).includes(value ?? "")
    ? (value as Show)
    : "all";

const narrowed = (narrow: Narrowed, query: URLSearchParams): URLSearchParams => {
  if (narrow.label !== null) query.set("labels", narrow.label);
  if (narrow.campaign !== null) query.set("campaigns", narrow.campaign);
  if (narrow.q !== "") query.set("q", narrow.q);
  return query;
};

async function readAttention(ws: string, narrow: Narrowed): Promise<Ready> {
  const rows: ListRow[] = [];
  let cursor: string | null = null;
  let read = 0;
  let loaded = 0;
  do {
    const query = narrowed(narrow, new URLSearchParams({ limit: String(ATTENTION_PAGE) }));
    if (cursor !== null) query.set("cursor", cursor);
    const page: Page = await readPage(ws, query);
    loaded += page.data.length;
    rows.push(...page.data.filter((row) => row.targets.some((one) => needsAPerson(factsOfList(one)))));
    cursor = page.meta.next_cursor;
    read += 1;
  } while (cursor !== null && read < ATTENTION_PAGES);
  const checked = cursor === null ? null : loaded;
  return { status: "ready", rows, readAt: new Date(), next: null, more: "idle", checked };
}

async function readFirst(ws: string, show: Show, narrow: Narrowed): Promise<Ready> {
  if (show === "attention") return readAttention(ws, narrow);
  const page = await readPage(
    ws,
    narrowed(narrow, new URLSearchParams(show === "all" ? {} : { status: show })),
  );
  const next = page.meta.next_cursor;
  return { status: "ready", rows: page.data, readAt: new Date(), next, more: "idle", checked: null };
}

function useList(ws: string, show: Show, narrow: Narrowed) {
  const { label, campaign, q } = narrow;
  const [state, setState] = useState<ListState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const moreBusy = useRef(false);
  // Each first read starts a new generation; the answer of a Show more from an earlier one is dropped.
  const generation = useRef(0);
  const expired = useSignIn();

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry counter; `expired` follows the location.
  useEffect(() => {
    let live = true;
    generation.current += 1;
    moreBusy.current = false;
    setState({ status: "loading" });
    readFirst(ws, show, { label, campaign, q }).then(
      (ready) => live && setState(ready),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (!live) return;
        if (error.state === "session_expired") expired();
        else setState({ status: "failed", error });
      },
    );
    return () => {
      live = false;
    };
  }, [ws, show, label, campaign, q, attempt]);

  const loadMore = () => {
    if (state.status !== "ready" || state.next === null || moreBusy.current) return;
    moreBusy.current = true;
    setState({ ...state, more: "busy" });
    const mine = generation.current;
    const query = narrowed(narrow, new URLSearchParams({ cursor: state.next }));
    if (show !== "all") query.set("status", show);
    readPage(ws, query).then(
      (page) => {
        if (mine !== generation.current) return;
        moreBusy.current = false;
        setState((now) => {
          if (now.status !== "ready") return now;
          const known = new Set(now.rows.map((one) => one.id));
          const fresh = page.data.filter((one) => !known.has(one.id));
          const rows = [...now.rows, ...fresh];
          return { ...now, rows, readAt: new Date(), next: page.meta.next_cursor, more: "idle" };
        });
      },
      (error: unknown) => {
        if (mine !== generation.current) return;
        moreBusy.current = false;
        setState((now) => (now.status === "ready" ? { ...now, more: "failed" } : now));
        if (!(error instanceof ApiError)) throw error;
        if (error.state === "session_expired") expired();
      },
    );
  };
  return { state, loadMore, retry: () => setAttempt((now) => now + 1) };
}

function RowTime({ row, readAt }: { row: ListRow; readAt: Date }) {
  const waiting = row.targets
    .filter((one) => one.due_at !== null && wordOf(factsOfList(one)) === "pending")
    .flatMap((one) => {
      const at = dateOf(one.due_at);
      return at === null ? [] : [{ at, zone: one.due_tz ?? readZone() }];
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime())[0];
  if (waiting) {
    return waiting.at < readAt ? (
      <Trans id="posts.row.was_due">
        Was due <LocalizedDateTime value={waiting.at} timeZone={waiting.zone} />
      </Trans>
    ) : (
      <Trans id="posts.row.goes_out">
        Goes out <LocalizedDateTime value={waiting.at} timeZone={waiting.zone} />
      </Trans>
    );
  }
  const published = row.targets
    .flatMap((one) => dateOf(one.published_at) ?? [])
    .sort((a, b) => b.getTime() - a.getTime())[0];
  if (published) {
    return row.confirmed_by_person ? (
      <Trans id="posts.target.confirmed_at">
        Confirmed as published <LocalizedDateTime value={published} timeZone={readZone()} />
      </Trans>
    ) : (
      <Trans id="posts.row.published_at">
        Published <LocalizedDateTime value={published} timeZone={readZone()} />
      </Trans>
    );
  }
  const updated = dateOf(row.updated_at);
  if (updated === null) return null;
  return (
    <Trans id="posts.row.updated">
      Updated <LocalizedDateTime value={updated} timeZone={readZone()} />
    </Trans>
  );
}

function Author({ kind, name }: { kind: string; name: string | null | undefined }) {
  if (kind === "user" && name) return <DirText>{name}</DirText>;
  if (kind === "user" && name === null) return <Trans id="approval.former_member">former member</Trans>;
  if (kind === "user") return <Trans id="posts.author.member">Member</Trans>;
  return kind === "service" ? <Trans id="posts.author.service">Automation</Trans> : null;
}

function Choose({ row, bulk }: { row: ListRow; bulk: Bulk }) {
  const { t } = useLingui();
  const name = isolate(row.excerpt ?? t({ id: "posts.row.no_text", message: "No text yet" }));
  return (
    <Checkbox
      data-testid="post-choose"
      isSelected={bulk.chosen.has(row.id)}
      onChange={(on) => bulk.choose(row, on)}
      aria-label={t({ id: "posts.bulk.choose", message: `Choose ${name}` })}
      className="group flex min-h-6 min-w-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center gap-3 outline-none"
    >
      <Box />
    </Checkbox>
  );
}

interface RowProps {
  row: ListRow;
  ws: string;
  names: ReturnType<typeof useNames>;
  bulk: Bulk | null;
  readAt: Date;
}

// Where the channels' texts differ, the words above are one channel's, and the row says whose.
function ExcerptOf({ row, names }: Pick<RowProps, "row" | "names">) {
  const of = row.targets.find((one) => one.channel_id === row.excerpt_channel_id);
  if (of === undefined) return null;
  const channel = isolate(names(of.channel_id, of.channel_name).channel);
  return (
    <p data-testid="post-excerpt-of" className="text-sm text-text-muted">
      <Trans id="posts.row.excerpt_of">Text for {channel}. Other channels have their own.</Trans>
    </p>
  );
}

function Row({ row, ws, names, bulk, readAt }: RowProps) {
  const facts = row.targets.map(factsOfList);
  const headline = headlineOf(row.status, facts, row.approval_notice);
  return (
    <Card as="li" data-testid="post-row" data-post-id={row.id} className="flex flex-col items-start gap-2">
      <div className="flex max-w-full items-start gap-3 [&_a]:font-semibold">
        {bulk === null ? null : <Choose row={row} bulk={bulk} />}
        <Link
          to={`/w/${ws}/posts/${row.id}`}
          className="min-h-6 pointer-coarse:min-h-11 min-w-0 wrap-anywhere link-alone"
        >
          {row.excerpt ? <DirText>{row.excerpt}</DirText> : <Trans id="posts.row.no_text">No text yet</Trans>}
        </Link>
      </div>
      <ExcerptOf row={row} names={names} />
      <div className="flex flex-wrap items-center gap-3">
        <HeadlineTag data-testid="post-headline" status={headline.key}>
          <HeadlineWord headline={headline} />
        </HeadlineTag>
        {facts.some(needsAPerson) ? (
          <StatusTag data-testid="post-attention" tone="attention" mark="attention">
            <Trans id="posts.row.attention">Needs you</Trans>
          </StatusTag>
        ) : null}
      </div>
      {headline.m > 1 ? (
        <p data-testid="post-summary" className="text-sm">
          <Summary headline={headline} />
        </p>
      ) : null}
      {row.labels.length > 0 ? (
        <TagRow
          data-testid="post-labels"
          tags={row.labels.map((label) => ({
            key: label.id,
            tag: <LabelChip name={label.name} colour={label.colour} />,
          }))}
        />
      ) : null}
      <ul className="flex flex-col gap-1 text-sm">
        {row.targets.map((one) => {
          const named = names(one.channel_id, one.channel_name);
          return (
            <li key={one.variant_id} data-testid="post-target">
              <DirText>{named.channel}</DirText>
              <LocaleTag locale={one.locale} />
              {": "}
              <TargetLabel
                word={wordOf(factsOfList(one), readAt)}
                provider={named.provider}
                channel={named.channel}
              />
              <UnscheduledMark shown={one.unscheduled_change} />
            </li>
          );
        })}
      </ul>
      <span className="text-sm text-text-muted">
        <RowTime row={row} readAt={readAt} /> · <Author kind={row.author_kind} name={row.author_name} />
      </span>
    </Card>
  );
}

function Loading({ retry }: { retry: () => void }) {
  return (
    <LoadingStatus shape="rows" label={<Trans id="posts.loading">Loading your posts</Trans>} retry={retry} />
  );
}

function Failed({ error, retry }: { error: ApiError; retry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <ErrorPanel what={<Trans id="posts.failed.what">We could not load your posts</Trans>} error={error} />
      <Button data-testid="posts-retry" onPress={retry}>
        <Trans id="posts.retry">Try again</Trans>
      </Button>
    </div>
  );
}

function PostSearch({ initial, onSearch }: { initial: string; onSearch: (q: string) => void }) {
  const { t } = useLingui();
  return (
    <SearchBox
      label={t({ id: "posts.search.label", message: "Search posts" })}
      clearLabel={t({ id: "posts.search.clear", message: "Clear the search" })}
      submitLabel={t({ id: "posts.search.submit", message: "Search" })}
      testId="posts-search"
      initial={initial}
      maxLength={64}
      onSearch={onSearch}
    />
  );
}

function Empty({
  show,
  narrowedDown,
  searched,
  canCompose,
  clear,
}: {
  show: Show;
  narrowedDown: boolean;
  searched: boolean;
  canCompose: boolean;
  clear: () => void;
}) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { ws = "" } = useParams();
  if (show === "attention") {
    return (
      <EmptyState kind="cleared" title={<Trans id="posts.empty.cleared">Nothing needs you</Trans>}>
        <Trans id="posts.empty.cleared_meaning">No post is waiting for your check right now.</Trans>
      </EmptyState>
    );
  }
  if (searched) {
    return (
      <EmptyState
        kind="filtered-out"
        title={<Trans id="posts.empty.search">No posts match your search</Trans>}
        onClearFilters={clear}
      >
        <span data-testid="posts-search-empty">
          <Trans id="posts.empty.search_meaning">Try other words, or fewer of them.</Trans>
        </span>
      </EmptyState>
    );
  }
  if (show !== "all" || narrowedDown) {
    return (
      <EmptyState
        kind="filtered-out"
        title={<Trans id="posts.empty.filtered">No posts match these filters</Trans>}
        onClearFilters={clear}
      />
    );
  }
  return (
    <EmptyState
      kind="first-use"
      title={<Trans id="posts.empty.first">No posts yet</Trans>}
      {...(canCompose
        ? {
            action: {
              label: t({ id: "posts.new", message: "New post" }),
              onPress: () => void navigate(`/w/${ws}/posts/new`),
              testId: "posts-empty-new",
            },
          }
        : {})}
    >
      <Trans id="posts.empty.first_meaning">Posts you write for your channels show here.</Trans>
    </EmptyState>
  );
}

interface RowsProps {
  state: Ready;
  ws: string;
  loadMore: () => void;
  bulk: Bulk | null;
}

function Rows({ state, ws, loadMore, bulk }: RowsProps) {
  const names = useNames(ws);
  return (
    <>
      <ul className="flex flex-col gap-3">
        {state.rows.map((row) => (
          <Row key={row.id} row={row} ws={ws} names={names} bulk={bulk} readAt={state.readAt} />
        ))}
      </ul>
      {state.next === null ? null : (
        <div ref={keepPlace} className="flex flex-col items-start gap-3">
          {state.more === "failed" ? (
            <p data-testid="posts-more-error" role="alert">
              <Trans id="posts.more_failed">
                We could not load more posts. The ones above are still current. Try again.
              </Trans>
            </p>
          ) : null}
          <Button data-testid="posts-more" busy={state.more === "busy"} onPress={loadMore}>
            <Trans id="posts.more">Show more</Trans>
          </Button>
        </div>
      )}
    </>
  );
}

function Filter({ show, onChange }: { show: Show; onChange: (show: Show) => void }) {
  const { t } = useLingui();
  const words: Record<Show, string> = {
    all: t({ id: "posts.filter.all", message: "All posts" }),
    attention: t({ id: "posts.filter.attention", message: "Needs attention" }),
    draft: t({ id: "posts.headline.draft", message: "Draft" }),
    in_review: t({ id: "posts.headline.in_review", message: "In review" }),
    changes_requested: t({ id: "posts.headline.changes_requested", message: "Changes requested" }),
    approved: t({ id: "posts.headline.approved", message: "Approved" }),
    scheduled: t({ id: "posts.headline.scheduled", message: "Scheduled" }),
    publishing: t({ id: "posts.headline.publishing", message: "Publishing" }),
    published: t({ id: "posts.headline.published", message: "Published" }),
    partially_published: t({ id: "posts.headline.partly", message: "Partly published" }),
    failed: t({ id: "posts.headline.failed", message: "Failed" }),
    missed: t({ id: "posts.headline.missed", message: "Missed" }),
    archived: t({ id: "posts.headline.archived", message: "Archived" }),
  };
  return (
    <Select
      testId="posts-filter"
      label={t({ id: "posts.filter.label", message: "Show" })}
      value={show}
      onChange={(value) => onChange(showOf(value))}
      options={(Object.keys(words) as Show[]).map((value) => ({ value, label: words[value] }))}
    />
  );
}

const stateName = (state: ListState, show: Show, narrowedDown: boolean) => {
  if (state.status !== "ready") return state.status;
  if (state.rows.length > 0) return "list";
  if (show === "attention") return "cleared";
  return show === "all" && !narrowedDown ? "empty" : "filtered";
};

// The rows with what can be done to several of them. It stays while the list reads again, so the choice and the
// outcomes are kept.
function Chosen({
  ws,
  view,
  state,
  loadMore,
  reload,
  canEdit,
}: {
  ws: string;
  /** What the list is filtered and searched by: another view is other posts. */
  view: string;
  state: ListState;
  loadMore: () => void;
  reload: () => void;
  canEdit: boolean;
}) {
  const rows = state.status === "ready" ? state.rows : [];
  const bulk = useBulk(ws, state.status === "ready" ? rows : null, view, reload);
  return (
    <>
      {canEdit ? (
        <>
          <BulkResults bulk={bulk} />
          <BulkBar ws={ws} bulk={bulk} />
        </>
      ) : null}
      {state.status === "ready" && rows.length > 0 ? (
        <Rows state={state} ws={ws} loadMore={loadMore} bulk={canEdit ? bulk : null} />
      ) : null}
    </>
  );
}

// Offered where the view's rows are a filter the server has: Needs attention is read here, row by row.
function ExportOfView(props: { ws: string; show: Show; narrow: Narrowed; state: ListState }) {
  const { ws, show, narrow, state } = props;
  if (show === "attention" || state.status !== "ready" || state.rows.length === 0) return null;
  const query = new URLSearchParams(show === "all" ? {} : { status: show });
  return <PostsExport ws={ws} query={narrowed(narrow, query)} />;
}

// The longest search the API accepts.
const SEARCH_MAX = 64;

function Posts({ ws }: { ws: string }) {
  const [params, setParams] = useSearchParams();
  const show = showOf(params.get("show"));
  const narrow: Narrowed = {
    label: params.get("label"),
    campaign: params.get("campaign"),
    q: (params.get("q") ?? "").trim().slice(0, SEARCH_MAX),
  };
  const { state, loadMore, retry } = useList(ws, show, narrow);
  const canCompose = useCanEditPosts(ws);
  if (state.status === "failed" && state.error.state === "forbidden") return <ForbiddenPage />;
  const choose = (next: Show, to: Narrowed = narrow) =>
    setParams({
      ...(next === "all" ? {} : { show: next }),
      ...(to.label === null ? {} : { label: to.label }),
      ...(to.campaign === null ? {} : { campaign: to.campaign }),
      ...(to.q === "" ? {} : { q: to.q }),
    });
  const narrowedDown = narrow.label !== null || narrow.campaign !== null || narrow.q !== "";
  return (
    <div
      data-testid="posts-state"
      data-state={stateName(state, show, narrowedDown)}
      className="flex flex-col gap-5"
    >
      <h1 className="font-heading text-2xl">
        <Trans id="posts.title">Posts</Trans>
      </h1>
      <div className="flex flex-wrap items-end gap-5">
        <Filter show={show} onChange={(next) => choose(next)} />
        <NarrowFilters workspace={ws} narrow={narrow} onChange={(to) => choose(show, { ...narrow, ...to })} />
        <PostSearch initial={narrow.q} onSearch={(q) => choose(show, { ...narrow, q })} />
        <Link to={`/w/${ws}/board`} data-testid="posts-board" className={buttonLook("quiet")}>
          <Trans id="shell.nav.board">Board</Trans>
        </Link>
        <Link to={`/w/${ws}/import`} className={buttonLook("quiet")}>
          <Trans id="shell.nav.import">Import</Trans>
        </Link>
        {canCompose ? (
          <Link to={`/w/${ws}/posts/new`} data-testid="posts-new" className={buttonLook("primary")}>
            <Trans id="posts.new">New post</Trans>
          </Link>
        ) : null}
      </div>
      <ExportOfView ws={ws} show={show} narrow={narrow} state={state} />
      {state.status === "loading" ? <Loading retry={retry} /> : null}
      {state.status === "failed" ? <Failed error={state.error} retry={retry} /> : null}
      {state.status === "ready" && state.rows.length === 0 ? (
        <Empty
          show={show}
          narrowedDown={narrowedDown}
          canCompose={canCompose}
          searched={narrow.q !== ""}
          clear={() => choose("all", { label: null, campaign: null, q: "" })}
        />
      ) : null}
      <Chosen
        ws={ws}
        view={JSON.stringify([show, narrow])}
        {...{ state, loadMore }}
        reload={retry}
        canEdit={canCompose}
      />
      {state.status === "ready" && state.checked !== null ? (
        <p data-testid="posts-checked-note" className="text-sm">
          <Trans id="posts.checked_note">
            Only the newest <LocalizedNumber value={state.checked} /> posts were checked for this view.
          </Trans>
        </p>
      ) : null}
    </div>
  );
}

export function PostsPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return <Posts key={ws} ws={ws} />;
}
