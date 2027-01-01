import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  BULK_APPROVE_MAX,
  type InboxAnswer,
  type InboxItem,
  inboxAnswer,
} from "@shoutory/core/approval/view-model";
import { useState } from "react";
import {
  Cell,
  Checkbox,
  Column,
  Pressable,
  Row,
  type Selection,
  Table,
  TableBody,
  TableHeader,
  useTableOptions,
} from "react-aria-components";
import { Link, useNavigate, useParams } from "react-router";
import { readZone } from "../../../account/prefs";
import { useLoad } from "../../../account/use-load";
import { ApiError, request } from "../../../http/client";
import { formatNumber } from "../../../i18n/i18n";
import { ForbiddenPage, NotFoundPage } from "../../../pages/system-pages";
import { useNeedsServer } from "../../../shell/offline-banner";
import { isUnknownWorkspace, useCan, useShellData } from "../../../shell/shell-data";
import { Box } from "../../../ui/box";
import { Button, buttonLook } from "../../../ui/button";
import { type Column as ColumnOf, DataTable } from "../../../ui/data-table";
import { DirText, nameList } from "../../../ui/dir-text";
import { EmptyState } from "../../../ui/empty-state";
import { ErrorPanel } from "../../../ui/error-panel";
import { keepPlace } from "../../../ui/keep-place";
import { LoadingStatus } from "../../../ui/loading-status";
import { DATE_CELL, LocalizedDateTime, useFormatPrefs } from "../../../ui/localized";
import { MediaStill } from "../../../ui/media-still";
import { PageHead } from "../../../ui/page-head";
import { PHONE, useMediaQuery } from "../../../ui/use-media-query";
import { AiMark } from "../ai-mark";
import { useKindWord } from "../approval-words";
import { BulkDialog } from "./bulk-dialog";

// The requests waiting for the signed-in member. A row opens its request; a row that cannot be approved in bulk keeps
// its place and says why on the row, so the keyboard reaches the reason with the row.
const PAGE = 25;
const rootOf = (ws: string) => `/api/v1/workspaces/${ws}/approval-requests`;

type Why = "not_publish" | "stale" | "other_step";

function whyNot(item: InboxItem, step: number | null): Why | null {
  if (item.kind !== "publish") return "not_publish";
  if (item.stale) return "stale";
  return step !== null && item.current_step !== step ? "other_step" : null;
}

function useWhyWords(): Record<Why, string> {
  const { t } = useLingui();
  return {
    not_publish: t({
      id: "approval.inbox.why.not_publish",
      message: "Only a request to publish can be approved here. Open it to decide.",
    }),
    stale: t({
      id: "approval.inbox.why.stale",
      message: "This post changed after it was submitted. Open it to review.",
    }),
    other_step: t({
      id: "approval.inbox.why.other_step",
      message: "It is at another step than the ones you selected.",
    }),
  };
}

const BOX_LABEL = "group flex min-h-6 pointer-coarse:min-h-11 items-center outline-none";

function Columns() {
  const { selectionMode } = useTableOptions();
  const { t } = useLingui();
  return (
    <TableHeader>
      {selectionMode === "multiple" ? (
        <Column className="w-10 text-start">
          <Checkbox
            slot="selection"
            className={BOX_LABEL}
            aria-label={t({
              id: "approval.inbox.select_all",
              message: "Select every request that can be approved here",
            })}
          >
            <Box />
          </Checkbox>
        </Column>
      ) : null}
      <Column isRowHeader className="pe-5 text-start">
        <Trans id="approval.inbox.col_post">Post</Trans>
      </Column>
      <Column className="pe-5 text-start">
        <Trans id="approval.inbox.col_asks">Asks for</Trans>
      </Column>
      <Column className="pe-5 text-start">
        <Trans id="approval.inbox.col_step">Step</Trans>
      </Column>
      <Column className="text-start">
        <Trans id="approval.inbox.col_due">Due</Trans>
      </Column>
    </TableHeader>
  );
}

function Thumb({ ws, item }: { ws: string; item: InboxItem }) {
  if (item.thumb_media_id === null) return null;
  const medium = `/api/v1/workspaces/${ws}/media/${item.thumb_media_id}/derivatives`;
  return (
    <MediaStill
      list
      thumb={`${medium}/thumb`}
      video={`${medium}/stripped`}
      alt=""
      className="size-10 shrink-0 rounded-sm object-cover"
    />
  );
}

function PostSummary({ ws, item, why }: { ws: string; item: InboxItem; why: Why | null }) {
  const { t } = useLingui();
  const words = useWhyWords();
  return (
    <div className="flex items-center gap-3">
      <Thumb ws={ws} item={item} />
      <div className="flex min-w-0 flex-col [&>a]:font-semibold">
        {/* The press stays on the link: with a selection, the row around it would select as well. */}
        <Pressable>
          <Link to={`/w/${ws}/approvals/${item.request_id}`} className="link-alone">
            <DirText>
              {item.preview === "" ? t({ id: "approval.inbox.no_text", message: "(no text)" }) : item.preview}
            </DirText>
          </Link>
        </Pressable>
        <span className="text-sm text-text-muted">{nameList(item.channels)}</span>
        {item.ai_assisted ? <AiMark level="some" /> : null}
        {why === null ? null : (
          <span data-testid="approval-why" data-why={why} className="text-sm text-text-muted">
            {words[why]}
          </span>
        )}
      </div>
    </div>
  );
}

function AsksFor({ item }: { item: InboxItem }) {
  const { t } = useLingui();
  const kindWord = useKindWord();
  const prefs = useFormatPrefs();
  return (
    <>
      {kindWord(item.kind)}
      {" · "}
      {t({ id: "approval.inbox.version", message: `version ${formatNumber(item.version_no, prefs)}` })}
    </>
  );
}

function StepOf({ item }: { item: InboxItem }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  return t({
    id: "approval.inbox.step",
    message: `${formatNumber(item.current_step, prefs)} of ${formatNumber(item.step_count, prefs)}`,
  });
}

function Due({ at }: { at: string | null }) {
  return at === null ? (
    <Trans id="approval.inbox.no_due">No due time</Trans>
  ) : (
    <LocalizedDateTime value={new Date(at)} timeZone={readZone()} />
  );
}

function InboxRow({ ws, item, why }: { ws: string; item: InboxItem; why: Why | null }) {
  const { t } = useLingui();
  const { selectionBehavior } = useTableOptions();
  return (
    <Row
      id={item.request_id}
      data-testid="approval-row"
      data-request={item.request_id}
      data-stale={item.stale}
    >
      {selectionBehavior === "toggle" ? (
        <Cell>
          <Checkbox
            slot="selection"
            className={BOX_LABEL}
            aria-label={t({ id: "approval.inbox.select_one", message: "Select this request" })}
          >
            <Box />
          </Checkbox>
        </Cell>
      ) : null}
      <Cell className="pe-5">
        <PostSummary ws={ws} item={item} why={why} />
      </Cell>
      <Cell className="pe-5">
        <AsksFor item={item} />
      </Cell>
      <Cell className="pe-5">
        <StepOf item={item} />
      </Cell>
      <Cell className={DATE_CELL}>
        <Due at={item.due_at} />
      </Cell>
    </Row>
  );
}

interface ListProps {
  ws: string;
  items: InboxItem[];
  chosen: string[];
  reasons: ReadonlyMap<string, Why | null>;
  selection: Selection;
  onSelect: (selection: Selection) => void;
}

// A phone has cards in place of the grid: each row's box chooses it, and one above them chooses every request.
function useCardColumns({ ws, chosen, reasons, onSelect }: ListProps): ColumnOf<InboxItem>[] {
  const { t } = useLingui();
  const pick = (id: string, on: boolean) =>
    onSelect(new Set(on ? [...chosen, id] : chosen.filter((one) => one !== id)));
  return [
    {
      id: "post",
      header: t({ id: "approval.inbox.col_post", message: "Post" }),
      cell: (item) => (
        <div className="flex items-start gap-3">
          <Checkbox
            className={BOX_LABEL}
            isSelected={chosen.includes(item.request_id)}
            isDisabled={reasons.get(item.request_id) !== null && !chosen.includes(item.request_id)}
            onChange={(on) => pick(item.request_id, on)}
            aria-label={t({ id: "approval.inbox.select_one", message: "Select this request" })}
          >
            <Box />
          </Checkbox>
          <PostSummary ws={ws} item={item} why={reasons.get(item.request_id) ?? null} />
        </div>
      ),
    },
    {
      id: "asks",
      header: t({ id: "approval.inbox.col_asks", message: "Asks for" }),
      cell: (item) => <AsksFor item={item} />,
    },
    {
      id: "step",
      header: t({ id: "approval.inbox.col_step", message: "Step" }),
      cell: (item) => <StepOf item={item} />,
    },
    {
      id: "due",
      header: t({ id: "approval.inbox.col_due", message: "Due" }),
      cell: (item) => <Due at={item.due_at} />,
    },
  ];
}

function InboxCards(props: ListProps) {
  const { t } = useLingui();
  const columns = useCardColumns(props);
  const all = t({
    id: "approval.inbox.select_all",
    message: "Select every request that can be approved here",
  });
  return (
    <div className="flex flex-col gap-3">
      <div data-testid="approval-select-all">
        <Checkbox
          className={BOX_LABEL}
          isSelected={props.selection === "all"}
          onChange={(on) => props.onSelect(on ? "all" : new Set())}
        >
          <Box />
          <span className="ms-3 text-sm">{all}</span>
        </Checkbox>
      </div>
      <DataTable
        label={t({ id: "approval.inbox.title", message: "Approvals" })}
        testId="approval-inbox-scroll"
        rows={props.items}
        rowId={(item) => item.request_id}
        rowProps={(item) => ({
          "data-testid": "approval-row",
          "data-request": item.request_id,
          "data-stale": String(item.stale),
        })}
        columns={columns}
      />
    </div>
  );
}

function InboxGrid({ ws, items, chosen, reasons, selection, onSelect }: ListProps) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const cannotJoin = items.map((item) => item.request_id).filter((id) => reasons.get(id) !== null);
  const step = items.find((item) => item.request_id === chosen[0])?.current_step ?? null;
  return (
    <section
      className="relative overflow-x-auto"
      aria-label={t({ id: "approval.inbox.title", message: "Approvals" })}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
      tabIndex={0}
      data-testid="approval-inbox-scroll"
    >
      <Table
        aria-label={t({ id: "approval.inbox.title", message: "Approvals" })}
        selectionMode="multiple"
        selectionBehavior="toggle"
        selectedKeys={selection === "all" ? new Set(chosen) : selection}
        disabledKeys={cannotJoin}
        disabledBehavior="selection"
        onSelectionChange={onSelect}
        onRowAction={(key) => void navigate(`/w/${ws}/approvals/${String(key)}`)}
        className="w-full text-start"
      >
        <Columns />
        <TableBody items={items} dependencies={[step]}>
          {(item) => <InboxRow ws={ws} item={item} why={reasons.get(item.request_id) ?? null} />}
        </TableBody>
      </Table>
    </section>
  );
}

function selectedIds(selection: Selection, items: InboxItem[]): string[] {
  if (selection !== "all") return [...selection].map(String);
  const eligible = items.filter((item) => whyNot(item, null) === null);
  const step = eligible[0]?.current_step;
  return eligible.filter((item) => item.current_step === step).map((item) => item.request_id);
}

// The rows read so far and the way to the next page.
function usePages(ws: string, first: InboxAnswer) {
  const [items, setItems] = useState(first.items);
  const [cursor, setCursor] = useState(first.next_cursor);
  const [more, setMore] = useState<"idle" | "busy" | ApiError>("idle");
  const showMore = async () => {
    if (cursor === null) return;
    setMore("busy");
    try {
      const path = `${rootOf(ws)}?limit=${PAGE}&cursor=${encodeURIComponent(cursor)}`;
      const page = await request(inboxAnswer, path);
      setItems((now) => [...now, ...page.items]);
      setCursor(page.next_cursor);
      setMore("idle");
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setMore(error);
    }
  };
  return { items, cursor, more, showMore };
}

function BulkButton({ count, onPress }: { count: number; onPress: () => void }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const needs = useNeedsServer();
  const tooMany = count > BULK_APPROVE_MAX;
  const reason = tooMany
    ? t({
        id: "approval.inbox.bulk_cap",
        message: `You can approve up to ${formatNumber(BULK_APPROVE_MAX, prefs)} at once.`,
      })
    : count === 0
      ? t({ id: "approval.inbox.bulk_none", message: "Select the requests to approve." })
      : "reason" in needs
        ? needs.reason
        : undefined;
  return (
    <Button
      rank="primary"
      data-testid="approval-bulk"
      onPress={onPress}
      {...(reason === undefined ? {} : { "aria-disabled": true as const, reason })}
    >
      {t({
        id: "approval.inbox.bulk",
        message: plural(count, {
          0: "Approve selected",
          one: "Approve 1 selected",
          other: `Approve ${formatNumber(count, prefs)} selected`,
        }),
      })}
    </Button>
  );
}

function Waiting({ ws, first, onChanged }: { ws: string; first: InboxAnswer; onChanged: () => void }) {
  const phone = useMediaQuery(PHONE);
  const { items, cursor, more, showMore } = usePages(ws, first);
  const [selection, setSelection] = useState<Selection>(new Set());
  const [asking, setAsking] = useState(false);
  const chosen = selectedIds(selection, items);
  const step = items.find((item) => item.request_id === chosen[0])?.current_step ?? null;
  const reasons = new Map(items.map((item) => [item.request_id, whyNot(item, step)]));
  const list = { ws, items, chosen, reasons, selection, onSelect: setSelection };
  return (
    <div className="flex flex-col gap-4" data-testid="approval-inbox">
      <div className="flex flex-wrap items-center gap-3">
        <BulkButton count={chosen.length} onPress={() => setAsking(true)} />
      </div>
      {phone ? <InboxCards {...list} /> : <InboxGrid {...list} />}
      {more instanceof ApiError ? (
        <ErrorPanel
          error={more}
          what={<Trans id="approval.inbox.more.what">We could not load more requests</Trans>}
          onRetry={() => void showMore()}
        />
      ) : null}
      {cursor === null ? null : (
        <div ref={keepPlace}>
          <Button data-testid="approval-more" busy={more === "busy"} onPress={() => void showMore()}>
            <Trans id="approval.inbox.more">Show more</Trans>
          </Button>
        </div>
      )}
      {asking ? (
        <BulkDialog
          ws={ws}
          items={items.filter((item) => chosen.includes(item.request_id))}
          onClose={(changed) => {
            setAsking(false);
            if (changed) onChanged();
          }}
        />
      ) : null}
    </div>
  );
}

function Body({
  ws,
  load,
  onChanged,
}: {
  ws: string;
  load: ReturnType<typeof useLoad<InboxAnswer>>;
  onChanged: () => void;
}) {
  const { state } = load;
  if (state.status === "failed") {
    if (state.error.state === "forbidden") return <ForbiddenPage />;
    return (
      <ErrorPanel
        focusOnMount
        error={state.error}
        what={<Trans id="approval.inbox.load.what">We could not load the waiting requests</Trans>}
        onRetry={load.reload}
      />
    );
  }
  if (state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="approval.inbox.loading">Loading the waiting requests</Trans>}
        retry={load.reload}
        reserve="min-h-24"
      />
    );
  }
  if (state.data.items.length === 0) {
    return (
      <EmptyState
        kind="cleared"
        title={<Trans id="approval.inbox.empty.title">Nothing is waiting for you</Trans>}
      >
        <Trans id="approval.inbox.empty.body">
          When a post needs your approval it appears here. Requests you wrote, or already decided, are not
          listed.
        </Trans>
      </EmptyState>
    );
  }
  // A different first page is a different list: it starts again with nothing selected and no later pages.
  const key = state.data.items.map((item) => item.request_id).join();
  return <Waiting key={key} ws={ws} first={state.data} onChanged={onChanged} />;
}

export function ApprovalInboxPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const allowed = useCan(ws, "posts.view");
  const canManage = useCan(ws, "settings.manage");
  const [round, setRound] = useState(0);
  const load = useLoad(inboxAnswer, `${rootOf(ws)}?limit=${PAGE}`, round);
  const mine = "error" in shell ? undefined : shell.workspaces.find((one) => one.id === ws);
  if (isUnknownWorkspace(shell, ws) || mine?.organization_type === "personal") return <NotFoundPage />;
  if (!allowed) return <ForbiddenPage />;
  return (
    <section className="flex flex-col gap-4" data-testid="approval-page">
      <PageHead
        tabIndex={-1}
        title={<Trans id="approval.inbox.title">Approvals</Trans>}
        action={
          canManage ? (
            <Link to={`/w/${ws}/settings/approval-policy`} className={buttonLook("quiet")}>
              <Trans id="approval.title">Approval policy</Trans>
            </Link>
          ) : null
        }
      />
      <Body ws={ws} load={load} onChanged={() => setRound((now) => now + 1)} />
    </section>
  );
}
