import { Trans, useLingui } from "@lingui/react/macro";
import { BOARD_COLUMNS, type BoardColumn, REVIEW_COLUMNS } from "@shoutory/core/board";
import { type ReactNode, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { EmptyState } from "../../ui/empty-state";
import { LoadingStatus, useFirstSettled, useSettled } from "../../ui/loading-status";
import { LINK } from "../posts/post-effects";
import { BoardColumnView } from "./board-column";
import { type ColumnState, useBoard } from "./use-board";

const hasCards = (state: ColumnState) => state.status === "ready" && state.cards.length > 0;

// A review column shows when an approval policy covers the workspace or the column has cards, so a workspace without
// approvals sees no review column at all.
const shown = (name: BoardColumn, policy: boolean | null, state: ColumnState) =>
  !REVIEW_COLUMNS.includes(name) || policy === true || hasCards(state);

function pageState(states: readonly ColumnState[], settled: boolean): "loading" | "empty" | "list" {
  if (!settled) return "loading";
  const none = states.every((state) => state.status === "ready" && state.cards.length === 0);
  return none ? "empty" : "list";
}

function Board({ ws }: { ws: string }) {
  const canEdit = useCanEditPosts(ws);
  const board = useBoard(ws);
  const [said, say] = useState<ReactNode>(null);
  const states = BOARD_COLUMNS.map((name) => board.columns[name]);
  // The columns are read apart and end at different heights, so one placeholder stands until every first read has ended.
  const state = pageState(states, useFirstSettled(states.map((one) => one.status)));
  // The list of cards lays itself out again after its first draw, so the columns stand hidden behind the placeholder
  // for two frames before they are shown.
  const ready = useSettled(state !== "loading");
  const names = BOARD_COLUMNS.filter((name) => shown(name, board.policy, board.columns[name]));
  const retryLoading = () => {
    for (const name of BOARD_COLUMNS) if (board.columns[name].status === "loading") board.retry(name);
  };
  return (
    <div data-testid="board-state" data-state={state} className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-heading text-2xl">
          <Trans id="board.title">Board</Trans>
        </h1>
        <Link to={`/w/${ws}/posts`} className={LINK}>
          <Trans id="board.list_link">List view</Trans>
        </Link>
      </div>
      <div role="status" data-testid="board-live" className="text-sm">
        {said}
      </div>
      {canEdit ? null : (
        <p data-testid="board-readonly-note" className="text-sm text-text-muted">
          <Trans id="board.readonly">
            You can read the board. Moving posts needs a role that can edit them.
          </Trans>
        </p>
      )}
      <div className="relative min-w-0">
        {ready ? null : (
          <LoadingStatus
            shape="board"
            label={<Trans id="board.loading">Loading the board</Trans>}
            retry={retryLoading}
          />
        )}
        {state === "loading" ? null : (
          <div data-testid="board-area" className={ready ? undefined : "invisible absolute inset-x-0 top-0"}>
            {state === "empty" ? (
              <BoardEmpty ws={ws} canEdit={canEdit} />
            ) : (
              <BoardColumns ws={ws} names={names} board={board} canEdit={canEdit} say={say} />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function BoardEmpty({ ws, canEdit }: { ws: string; canEdit: boolean }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  return (
    <EmptyState
      kind="first-use"
      title={<Trans id="board.empty.title">No posts yet</Trans>}
      {...(canEdit
        ? {
            action: {
              label: t({ id: "posts.new", message: "New post" }),
              onPress: () => void navigate(`/w/${ws}/posts/new`),
              testId: "board-empty-new",
            },
          }
        : {})}
    >
      <Trans id="board.empty.meaning">
        Posts you write for your channels show here, by where they stand.
      </Trans>
    </EmptyState>
  );
}

function BoardColumns(props: {
  ws: string;
  names: readonly BoardColumn[];
  board: ReturnType<typeof useBoard>;
  canEdit: boolean;
  say: (said: ReactNode) => void;
}) {
  const { t } = useLingui();
  const { ws, board } = props;
  return (
    <section
      aria-label={t({ id: "board.columns", message: "Board columns" })}
      className="relative flex flex-col gap-6 md:flex-row md:items-start md:overflow-x-auto md:pb-3"
    >
      {props.names.map((name) => (
        <BoardColumnView
          key={name}
          ws={ws}
          name={name}
          state={board.columns[name]}
          canEdit={props.canEdit}
          say={props.say}
          reload={board.reload}
          retry={() => board.retry(name)}
          loadMore={() => board.loadMore(name)}
        />
      ))}
    </section>
  );
}

export function BoardPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return <Board key={ws} ws={ws} />;
}
