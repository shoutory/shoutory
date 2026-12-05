import { Trans } from "@lingui/react/macro";
import type { BoardColumn } from "@shoutory/core/board";
import { type ReactNode, useRef } from "react";
import { GridList } from "react-aria-components";
import type { ApiError } from "../../http/client";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { Late } from "../media/media-library";
import { BoardCard } from "./board-card";
import { useColumnNames } from "./board-words";
import type { ColumnState } from "./use-board";

interface Props {
  readonly ws: string;
  readonly name: BoardColumn;
  readonly state: ColumnState;
  readonly canEdit: boolean;
  readonly say: (said: ReactNode) => void;
  readonly reload: (names: readonly BoardColumn[]) => void;
  readonly retry: () => void;
  readonly loadMore: () => void;
}

function Skeleton() {
  return (
    <Late label={<Trans id="board.loading">Loading the board</Trans>}>
      <div data-testid="board-skeleton" className="flex flex-col gap-3">
        {["a", "b"].map((key) => (
          <div key={key} className="h-20 rounded-md bg-surface-sunken" />
        ))}
      </div>
    </Late>
  );
}

const stateOf = (state: ColumnState): string =>
  state.status === "ready" && state.cards.length === 0 ? "empty" : state.status;

function Failed({ name, error, retry }: { name: BoardColumn; error: ApiError; retry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <ErrorPanel
        what={<Trans id="board.failed.what">We could not load this column</Trans>}
        meaning={<Trans id="board.failed.meaning">Nothing was changed. The other columns are current.</Trans>}
        error={error}
      />
      <Button data-testid={`board-retry-${name}`} onPress={retry}>
        <Trans id="board.retry">Try again</Trans>
      </Button>
    </div>
  );
}

/** One column: its cards in a list the keyboard moves through, or the reason it has none. */
export function BoardColumnView(props: Props) {
  const { ws, name, state } = props;
  const title = useColumnNames()[name];
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <section
      data-testid={`board-column-${name}`}
      data-state={stateOf(state)}
      aria-labelledby={`board-heading-${name}`}
      className="flex min-w-0 flex-col gap-3 md:w-72 md:shrink-0"
    >
      <h2
        id={`board-heading-${name}`}
        ref={heading}
        tabIndex={-1}
        className="font-heading text-lg outline-none"
      >
        {title}
      </h2>
      {state.status === "loading" ? <Skeleton /> : null}
      {state.status === "failed" ? <Failed name={name} error={state.error} retry={props.retry} /> : null}
      {state.status === "ready" ? (
        <p role="status" data-testid={`board-refresh-failed-${name}`} className="text-sm">
          {state.refresh === "failed" ? (
            <Trans id="board.refresh_failed">
              We could not refresh this column, so these posts may be out of date.
            </Trans>
          ) : null}
        </p>
      ) : null}
      {state.status === "ready" && state.cards.length === 0 ? (
        <p className="text-sm text-text-muted">
          <Trans id="board.column.empty">No posts in this column.</Trans>
        </p>
      ) : null}
      {state.status === "ready" && state.cards.length > 0 ? (
        <GridList
          aria-label={title}
          keyboardNavigationBehavior="tab"
          className="flex flex-col gap-3 outline-none"
        >
          {state.cards.map((card) => (
            <BoardCard
              key={card.id}
              ws={ws}
              card={card}
              canEdit={props.canEdit}
              place={{
                ws,
                postId: card.id,
                version: "",
                refresh: () => props.reload([name, ...card.moves.map((move) => move.column)]),
                say: props.say,
                settled: () => heading.current?.focus(),
              }}
            />
          ))}
        </GridList>
      ) : null}
      {state.status === "ready" && state.next !== null ? (
        <div className="flex flex-col items-start gap-3">
          {state.more === "failed" ? (
            <p role="alert" data-testid={`board-more-error-${name}`}>
              <Trans id="board.more_failed">
                We could not load more posts. The ones above are still current.
              </Trans>
            </p>
          ) : null}
          <Button data-testid={`board-more-${name}`} busy={state.more === "busy"} onPress={props.loadMore}>
            <Trans id="board.more">Show more</Trans>
          </Button>
        </div>
      ) : null}
    </section>
  );
}
