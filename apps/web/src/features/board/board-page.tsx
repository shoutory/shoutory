import { Trans, useLingui } from "@lingui/react/macro";
import { BOARD_COLUMNS, type BoardColumn, REVIEW_COLUMNS } from "@shoutory/core/board";
import { type ReactNode, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { EmptyState } from "../../ui/empty-state";
import { LINK } from "../posts/post-effects";
import { BoardColumnView } from "./board-column";
import { type ColumnState, useBoard } from "./use-board";

const hasCards = (state: ColumnState) => state.status === "ready" && state.cards.length > 0;

// A review column shows when an approval policy covers the workspace or the column has cards, so a workspace without
// approvals sees no review column at all.
const shown = (name: BoardColumn, policy: boolean | null, state: ColumnState) =>
  !REVIEW_COLUMNS.includes(name) || policy === true || hasCards(state);

function pageState(states: readonly ColumnState[]): "loading" | "empty" | "list" {
  if (states.every((state) => state.status === "loading")) return "loading";
  const none = states.every((state) => state.status === "ready" && state.cards.length === 0);
  return none ? "empty" : "list";
}

function Board({ ws }: { ws: string }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const canEdit = useCanEditPosts(ws);
  const board = useBoard(ws);
  const [said, say] = useState<ReactNode>(null);
  const names = BOARD_COLUMNS.filter((name) => shown(name, board.policy, board.columns[name]));
  const state = pageState(BOARD_COLUMNS.map((name) => board.columns[name]));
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
      {state === "empty" ? (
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
      ) : (
        <section
          aria-label={t({ id: "board.columns", message: "Board columns" })}
          className="flex flex-col gap-6 md:flex-row md:items-start md:overflow-x-auto md:pb-3"
        >
          {names.map((name) => (
            <BoardColumnView
              key={name}
              ws={ws}
              name={name}
              state={board.columns[name]}
              canEdit={canEdit}
              say={say}
              reload={board.reload}
              retry={() => board.retry(name)}
              loadMore={() => board.loadMore(name)}
            />
          ))}
        </section>
      )}
    </div>
  );
}

export function BoardPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return <Board key={ws} ws={ws} />;
}
