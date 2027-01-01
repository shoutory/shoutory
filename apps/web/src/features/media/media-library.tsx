import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useMemo, useRef, useState } from "react";
import { Checkbox, GridList, GridListItem, Button as PlainButton, Pressable } from "react-aria-components";
import { Link, useParams } from "react-router";
import { z } from "zod";
import { type ApiError, request } from "../../http/client";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { useSignIn } from "../../session/use-sign-in";
import { isUnknownWorkspace, useCan, useShellData } from "../../shell/shell-data";
import { Box } from "../../ui/box";
import { Button } from "../../ui/button";
import { CARD } from "../../ui/card";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import { SearchBox } from "../../ui/search-box";
import { Select } from "../../ui/select";
import { Uploads } from "../composer/uploads";
import { NotKept, UploadButton, useKeptUploads } from "./library-upload";
import {
  asApiError,
  hasThumb,
  kindOf,
  LISTED_STATES,
  type Media,
  mediaSchema,
  reasonOf,
  rejectWords,
  STATE_WORDS,
  stateOf,
  UNKNOWN_STATE,
} from "./media";
import { BulkBar, type Kept, KeptWords, type SelectionState, useSelection } from "./media-bulk";
import { MediaUsage } from "./media-usage";

export const pageSchema = z.object({
  data: z.array(mediaSchema),
  meta: z.object({ next_cursor: z.string().nullable() }),
});
type Page = z.infer<typeof pageSchema>;

interface Filters {
  q: string;
  type: string;
  state: string;
  tag: string;
  kept: string;
  /** An order of the list, not a filter of it. */
  sort: string;
}
const NO_FILTERS: Filters = { q: "", type: "all", state: "all", tag: "", kept: "all", sort: "newest" };
const NO_ROWS: Media[] = [];
const isFiltered = (filters: Filters) =>
  filters.q !== "" ||
  filters.type !== "all" ||
  filters.state !== "all" ||
  filters.tag !== "" ||
  filters.kept !== "all";

function queryOf(filters: Filters, cursor?: string): string {
  const query = new URLSearchParams();
  if (filters.q !== "") query.set("q", filters.q);
  if (filters.type !== "all") query.set("type", filters.type);
  if (filters.state !== "all") query.set("state", filters.state);
  if (filters.tag !== "") query.set("tag", filters.tag);
  if (filters.kept !== "all") query.set("in_library", filters.kept);
  if (filters.sort !== "newest") query.set("sort", filters.sort);
  if (cursor !== undefined) query.set("cursor", cursor);
  const text = query.toString();
  return text === "" ? "" : `?${text}`;
}

interface Ready {
  status: "ready";
  rows: Media[];
  next: string | null;
  more: "idle" | "busy" | "failed";
  updating: boolean;
  refreshFailed: ApiError | null;
}
type ListState = { status: "loading" } | { status: "failed"; error: ApiError } | Ready;

const firstPage = (page: Page): Ready => ({
  status: "ready",
  rows: page.data,
  next: page.meta.next_cursor,
  more: "idle",
  updating: false,
  refreshFailed: null,
});

// A failed read keeps the tiles already shown (with a notice); only a first read failing, or a refusal, replaces them.
function afterFailure(now: ListState, error: ApiError): ListState {
  if (now.status === "ready" && error.state !== "forbidden")
    return { ...now, updating: false, refreshFailed: error };
  return { status: "failed", error };
}

function appended(now: Ready, page: Page): Ready {
  const known = new Set(now.rows.map((one) => one.id));
  const fresh = page.data.filter((one) => !known.has(one.id));
  return { ...now, rows: [...now.rows, ...fresh], next: page.meta.next_cursor, more: "idle" };
}

// A new filter keeps the tiles on screen, marked as updating, until its first page arrives.
function useMediaList(ws: string, filters: Filters, attempt: number) {
  const [state, setState] = useState<ListState>({ status: "loading" });
  const moreBusy = useRef(false);
  const generation = useRef(0);
  const expired = useSignIn();
  const base = `/api/v1/workspaces/${ws}/media`;
  const read = (cursor?: string) =>
    request(pageSchema, `${base}${queryOf(filters, cursor)}`, { envelope: false });

  // biome-ignore lint/correctness/useExhaustiveDependencies: `read` follows `filters`; `attempt` is the retry counter.
  useEffect(() => {
    let live = true;
    generation.current += 1;
    moreBusy.current = false;
    setState((now) => (now.status === "ready" ? { ...now, updating: true } : { status: "loading" }));
    read().then(
      (page) => live && setState(firstPage(page)),
      (error: unknown) => {
        const answer = asApiError(error);
        if (!live) return;
        if (answer.state === "session_expired") expired();
        else setState((now) => afterFailure(now, answer));
      },
    );
    return () => {
      live = false;
    };
  }, [base, filters, attempt]);

  const loadMore = () => {
    if (state.status !== "ready" || state.next === null || moreBusy.current) return;
    moreBusy.current = true;
    setState({ ...state, more: "busy" });
    // A page asked for under the old filters is dropped once the filters change.
    const asked = generation.current;
    const settled = (change: (now: Ready) => Ready) => {
      if (asked !== generation.current) return;
      moreBusy.current = false;
      setState((now) => (now.status === "ready" ? change(now) : now));
    };
    read(state.next).then(
      (page) => settled((now) => appended(now, page)),
      (error: unknown) => {
        const answer = asApiError(error);
        settled((now) => ({ ...now, more: "failed" }));
        if (answer.state === "session_expired") expired();
      },
    );
  };
  const update = (change: (rows: Media[]) => Media[]) =>
    setState((now) => (now.status === "ready" ? { ...now, rows: change(now.rows) } : now));
  return { state, loadMore, update };
}

function useWords() {
  const { t, i18n } = useLingui();
  return {
    state: (media: Media) => {
      const known = stateOf(media.state);
      return i18n._(known === "unknown" ? UNKNOWN_STATE : STATE_WORDS[known]);
    },
    reason: (media: Media) => {
      const known = reasonOf(media.reject_reason);
      return { known, words: rejectWords(media.reject_reason) };
    },
    all: t({ id: "media.filter.all", message: "All" }),
    image: t({ id: "media.filter.type.image", message: "Images" }),
    video: t({ id: "media.filter.type.video", message: "Videos" }),
  };
}
type Words = ReturnType<typeof useWords>;

export function KindIcon({ kind, testId }: { kind: "image" | "video"; testId: string }) {
  return (
    <span
      data-testid={testId}
      data-kind={kind}
      aria-hidden="true"
      className="flex size-full items-center justify-center"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        className="size-8 fill-none stroke-current stroke-2 text-text-muted"
      >
        {kind === "video" ? <path d="M8 5v14l11-7z" /> : <path d="M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4" />}
      </svg>
    </span>
  );
}

interface TileProps {
  media: Media;
  ws: string;
  words: Words;
  onTag: (tag: string) => void;
  selectable: boolean;
  kept: Kept | undefined;
}

function SelectBox() {
  return (
    <Checkbox
      slot="selection"
      data-testid="tile-select"
      className="group inline-flex size-6 pointer-coarse:size-11 shrink-0 items-center justify-center outline-none"
    >
      <Box />
    </Checkbox>
  );
}

function Tile({ media, ws, words, onTag, selectable, kept }: TileProps) {
  const { t } = useLingui();
  const reason = media.state === "rejected" ? words.reason(media) : null;
  // A failure belongs to one read of the list: the next read tries the thumbnail again.
  const [failed, setFailed] = useState<Media>();
  return (
    <div className="flex gap-3 sm:flex-col">
      {selectable ? <SelectBox /> : null}
      <div className="size-16 shrink-0 overflow-hidden rounded-md bg-surface-2 sm:aspect-square sm:size-auto">
        {hasThumb(media) && failed !== media ? (
          <img
            data-testid="tile-thumb"
            src={`/api/v1/workspaces/${ws}/media/${media.id}/derivatives/thumb`}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setFailed(media)}
            className="size-full object-cover"
          />
        ) : (
          <KindIcon kind={kindOf(media.mime)} testId="tile-icon" />
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span data-testid="tile-name" className="font-semibold wrap-anywhere [&_a]:font-semibold">
          {/* The press stays on the link: the tile around it would select, and move under the pointer. */}
          <Pressable>
            <Link
              data-testid="tile-link"
              to={`/w/${ws}/media/${media.id}`}
              className="inline-block min-h-6 max-w-full pointer-coarse:leading-11 link-alone"
            >
              <DirText>{media.file_name}</DirText>
            </Link>
          </Pressable>
        </span>
        <span data-testid="tile-state" data-state={stateOf(media.state)} className="text-sm">
          {words.state(media)}
        </span>
        {reason === null ? null : (
          <span data-testid="tile-reason" data-reason={reason.known} className="text-sm text-danger">
            {reason.words}
          </span>
        )}
        <KeptWords kept={kept} />
        <span className="flex flex-wrap gap-1">
          {media.tags.map((tag) => (
            <PlainButton
              key={tag}
              data-testid="tile-tag"
              aria-label={t({ id: "media.filter.by_tag", message: `Show only files tagged ${tag}` })}
              onPress={() => onTag(tag)}
              className="min-h-6 pointer-coarse:min-h-11 rounded-full border border-border px-2 text-sm outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
            >
              <DirText>{tag}</DirText>
            </PlainButton>
          ))}
        </span>
      </div>
    </div>
  );
}

interface ToolbarProps {
  filters: Filters;
  words: Words;
  onChange: (filters: Filters) => void;
}

function Toolbar({ filters, words, onChange }: ToolbarProps) {
  const { t, i18n } = useLingui();
  const set = (change: Partial<Filters>) => onChange({ ...filters, ...change });
  const tag = filters.tag;
  return (
    <div className="flex flex-wrap items-end gap-3">
      <SearchBox
        label={t({ id: "media.search.label", message: "Search by file name" })}
        clearLabel={t({ id: "media.search.clear", message: "Clear the search" })}
        submitLabel={t({ id: "media.search.submit", message: "Search" })}
        testId="media-search"
        onSearch={(q) => set({ q })}
      />
      <SearchBox
        label={t({ id: "media.filter.tag", message: "Tag" })}
        clearLabel={t({ id: "media.filter.tag_clear", message: "Clear the tag" })}
        submitLabel={t({ id: "media.filter.tag_submit", message: "Filter by tag" })}
        testId="media-tag-filter"
        onSearch={(text) => set({ tag: text })}
      />
      <Select
        label={t({ id: "media.filter.type", message: "Type" })}
        testId="media-type"
        value={filters.type}
        onChange={(type) => set({ type })}
        options={[
          { value: "all", label: words.all },
          { value: "image", label: words.image },
          { value: "video", label: words.video },
        ]}
      />
      <Select
        label={t({ id: "media.filter.state", message: "State" })}
        testId="media-state-filter"
        value={filters.state}
        onChange={(state) => set({ state })}
        options={[
          { value: "all", label: words.all },
          ...LISTED_STATES.map((state) => ({ value: state, label: i18n._(STATE_WORDS[state]) })),
        ]}
      />
      <Select
        label={t({ id: "media.filter.kept", message: "Kept" })}
        testId="media-kept-filter"
        value={filters.kept}
        onChange={(kept) => set({ kept })}
        options={[
          { value: "all", label: words.all },
          { value: "true", label: t({ id: "media.filter.kept.yes", message: "Kept files" }) },
          { value: "false", label: t({ id: "media.filter.kept.no", message: "Not kept" }) },
        ]}
      />
      <SortSelect value={filters.sort} onChange={(sort) => set({ sort })} />
      {tag === "" ? null : (
        <div ref={keepPlace} className="contents">
          <Button data-testid="media-tag-active" onPress={() => set({ tag: "" })}>
            <span>
              <Trans id="media.filter.tag_active">
                Remove the tag filter <DirText>{tag}</DirText>
              </Trans>
            </span>
          </Button>
        </div>
      )}
    </div>
  );
}

function SortSelect({ value, onChange }: { value: string; onChange: (sort: string) => void }) {
  const { t } = useLingui();
  return (
    <Select
      label={t({ id: "media.sort.label", message: "Sort by" })}
      testId="media-sort"
      value={value}
      onChange={onChange}
      options={[
        { value: "newest", label: t({ id: "media.sort.newest", message: "Newest first" }) },
        { value: "oldest", label: t({ id: "media.sort.oldest", message: "Oldest first" }) },
        { value: "name", label: t({ id: "media.sort.name", message: "Name" }) },
        { value: "size", label: t({ id: "media.sort.size", message: "Largest first" }) },
      ]}
    />
  );
}

function ShowMore({ state, loadMore }: { state: Ready; loadMore: () => void }) {
  if (state.next === null) return null;
  return (
    <div ref={keepPlace} className="flex flex-col items-start gap-3">
      {state.more === "failed" ? (
        <p data-testid="media-more-error" role="alert">
          <Trans id="media.more_failed">
            We could not load more media. The files above are still current. Try again.
          </Trans>
        </p>
      ) : null}
      <Button data-testid="media-more" busy={state.more === "busy"} onPress={loadMore}>
        <Trans id="media.more">Show more</Trans>
      </Button>
    </div>
  );
}

const GRID = "grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(10rem,1fr))]";

interface LoadedProps {
  state: Ready;
  ws: string;
  words: Words;
  filters: Filters;
  onChange: (filters: Filters) => void;
  loadMore: () => void;
  retry: () => void;
  selection: SelectionState | null;
}

function RefreshFailed({ error, retry }: { error: ApiError; retry: () => void }) {
  return (
    <div data-testid="media-refresh-error" role="alert" className="flex flex-col items-start gap-3">
      <ErrorPanel
        what={<Trans id="media.refresh_failed.what">We could not apply these filters</Trans>}
        meaning={<Trans id="media.refresh_failed.meaning">The files below are from before. Try again.</Trans>}
        error={error}
      />
      <Button data-testid="media-refresh-retry" onPress={retry}>
        <Trans id="media.retry">Try again</Trans>
      </Button>
    </div>
  );
}

function Loaded({ state, ws, words, filters, onChange, loadMore, retry, selection }: LoadedProps) {
  const { t } = useLingui();
  const notice = state.refreshFailed ? <RefreshFailed error={state.refreshFailed} retry={retry} /> : null;
  if (state.rows.length === 0)
    return (
      <>
        {notice}
        <Empty
          filtered={isFiltered(filters)}
          onClear={() => onChange({ ...NO_FILTERS, sort: filters.sort })}
        />
      </>
    );
  return (
    <>
      {notice}
      {state.updating ? (
        <p data-testid="media-updating" role="status">
          <Trans id="media.updating">Updating</Trans>
        </p>
      ) : null}
      <GridList
        aria-label={t({ id: "media.list_label", message: "Media files" })}
        items={state.rows}
        layout="grid"
        className={GRID}
        // The tiles are cached per row; a file's refusal reason lives outside the row, so it re-renders them.
        dependencies={[selection?.kept]}
        {...(selection
          ? {
              selectionMode: "multiple",
              selectedKeys: selection.selected,
              onSelectionChange: selection.choose,
            }
          : {})}
      >
        {(media) => (
          <GridListItem
            id={media.id}
            textValue={media.file_name}
            data-testid="media-tile"
            data-media-id={media.id}
            className={`${CARD} p-3 outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus data-selected:border-primary`}
          >
            <Tile
              media={media}
              ws={ws}
              words={words}
              onTag={(tag) => onChange({ ...filters, tag })}
              selectable={selection !== null}
              kept={selection?.kept.get(media.id)}
            />
          </GridListItem>
        )}
      </GridList>
      <ShowMore state={state} loadMore={loadMore} />
    </>
  );
}

function Empty({ filtered, onClear }: { filtered: boolean; onClear: () => void }) {
  if (filtered) {
    return (
      <EmptyState
        kind="filtered-out"
        title={<Trans id="media.empty.filtered">No media matches these filters</Trans>}
        onClearFilters={onClear}
      />
    );
  }
  return (
    <EmptyState kind="first-use" title={<Trans id="media.empty.title">No media yet</Trans>}>
      <Trans id="media.empty.meaning">Images and videos you upload here or add to posts appear here.</Trans>
    </EmptyState>
  );
}

function Failed({ error, retry }: { error: ApiError; retry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <ErrorPanel what={<Trans id="media.failed.what">We could not load your media</Trans>} error={error} />
      <Button data-testid="media-retry" onPress={retry}>
        <Trans id="media.retry">Try again</Trans>
      </Button>
    </div>
  );
}

const stateName = (state: ListState, filters: Filters) => {
  if (state.status !== "ready") return state.status;
  if (state.rows.length > 0) return "list";
  return isFiltered(filters) ? "filtered" : "empty";
};

// Keyed by the workspace (see the page), so nothing of the old workspace can reach the new one.
function MediaLibrary({ ws }: { ws: string }) {
  const [filters, setFilters] = useState(NO_FILTERS);
  const [attempt, setAttempt] = useState(0);
  const { state: listed, loadMore, update } = useMediaList(ws, filters, attempt);
  const uploads = useKeptUploads(ws, update);
  const mayUpload = useCan(ws, "library.edit");
  const words = useWords();
  const listedRows = listed.status === "ready" ? listed.rows : NO_ROWS;
  const freshRows = useMemo(() => listedRows.map(uploads.current), [listedRows, uploads.current]);
  const state: ListState = listed.status === "ready" ? { ...listed, rows: freshRows } : listed;
  const rows = state.status === "ready" ? state.rows : NO_ROWS;
  const selection = useSelection(rows);
  const heading = useRef<HTMLHeadingElement>(null);
  // Editing is allowed for the whole role, so the first row tells whether this caller may select.
  const selectable = rows[0]?.actions.includes("edit") === true;
  if (state.status === "failed" && state.error.state === "forbidden") return <ForbiddenPage />;
  return (
    <div data-testid="media-state" data-state={stateName(state, filters)} className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1
          ref={heading}
          tabIndex={-1}
          data-testid="media-heading"
          className="font-heading text-2xl outline-none"
        >
          <Trans id="media.title">Media</Trans>
        </h1>
        {mayUpload ? <UploadButton onPick={(files) => void uploads.uploader.add(files)} /> : null}
      </div>
      <MediaUsage ws={ws} files={rows.length} />
      <Uploads entries={uploads.uploader.entries} onRetry={uploads.uploader.retry} />
      <NotKept files={uploads.notKept} />
      <Toolbar filters={filters} words={words} onChange={setFilters} />
      {selectable ? (
        <BulkBar
          rows={rows}
          base={`/api/v1/workspaces/${ws}/media`}
          selection={selection}
          update={update}
          heading={heading}
        />
      ) : null}
      {state.status === "loading" ? (
        <LoadingStatus
          shape="cards"
          label={<Trans id="media.loading">Loading your media</Trans>}
          retry={() => setAttempt((now) => now + 1)}
        />
      ) : null}
      {state.status === "failed" ? (
        <Failed error={state.error} retry={() => setAttempt((now) => now + 1)} />
      ) : null}
      {state.status === "ready" ? (
        <Loaded
          state={state}
          ws={ws}
          words={words}
          filters={filters}
          onChange={setFilters}
          loadMore={loadMore}
          retry={() => setAttempt((now) => now + 1)}
          selection={selectable ? selection : null}
        />
      ) : null}
    </div>
  );
}

export function MediaLibraryPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return <MediaLibrary key={ws} ws={ws} />;
}
