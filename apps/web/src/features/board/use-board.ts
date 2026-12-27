import { BOARD_COLUMNS, type BoardColumn } from "@shoutory/core/board";
import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../http/client";
import { useSignIn } from "../../session/use-sign-in";
import { type Card, type ColumnPage, readColumn } from "./board-data";

export type ColumnState =
  | { status: "loading" }
  | { status: "failed"; error: ApiError }
  | {
      status: "ready";
      cards: Card[];
      /** When the cards were last read. */
      readAt: Date;
      next: string | null;
      more: "idle" | "busy" | "failed";
      /** `failed` when the last read after a move or a refusal did not answer: the cards shown may be out of date. */
      refresh: "ok" | "failed";
    };

type Columns = Record<BoardColumn, ColumnState>;
type Change = (name: BoardColumn, state: (now: ColumnState) => ColumnState) => void;
type Generations = Record<BoardColumn, number>;
const START = Object.fromEntries(BOARD_COLUMNS.map((name) => [name, { status: "loading" }])) as Columns;
const counter = () => Object.fromEntries(BOARD_COLUMNS.map((name) => [name, 0])) as Generations;

const appended = (latest: ColumnState, page: ColumnPage): ColumnState => {
  if (latest.status !== "ready") return latest;
  const known = new Set(latest.cards.map((card) => card.id));
  const fresh = page.data.filter((card) => !known.has(card.id));
  return {
    ...latest,
    cards: [...latest.cards, ...fresh],
    readAt: new Date(),
    next: page.meta.next_cursor,
    more: "idle",
  };
};

// Show more: the next page of one column, dropped when the column was read again meanwhile.
function useMore(ws: string, columns: Columns, change: Change, generation: Generations, expired: () => void) {
  return (name: BoardColumn) => {
    const now = columns[name];
    if (now.status !== "ready" || now.next === null || now.more === "busy") return;
    const mine = generation[name];
    change(name, () => ({ ...now, more: "busy" }));
    readColumn(ws, name, now.next).then(
      (page) => mine === generation[name] && change(name, (latest) => appended(latest, page)),
      (error: unknown) => {
        if (mine !== generation[name]) return;
        change(name, (latest) => (latest.status === "ready" ? { ...latest, more: "failed" } : latest));
        if (!(error instanceof ApiError)) throw error;
        if (error.state === "session_expired") expired();
      },
    );
  };
}

/**
 * The columns of the board, each read on its own so one that fails leaves the others. A read that follows a move or a
 * refusal keeps the cards on screen until the server answers, so nothing jumps and nothing moves before it does.
 */
export function useBoard(ws: string) {
  const [columns, setColumns] = useState<Columns>(START);
  const [policy, setPolicy] = useState<boolean | null>(null);
  // Each read of a column starts a new generation; an answer from an older one is dropped.
  const generation = useRef(counter());
  const expired = useSignIn();
  const change: Change = (name, state) => setColumns((now) => ({ ...now, [name]: state(now[name]) }));

  function fail(name: BoardColumn, error: unknown, quiet: boolean) {
    if (!(error instanceof ApiError)) throw error;
    if (error.state === "session_expired") expired();
    else {
      change(name, (now) =>
        quiet && now.status === "ready" ? { ...now, refresh: "failed" } : { status: "failed", error },
      );
    }
  }

  function load(name: BoardColumn, quiet: boolean) {
    generation.current[name] += 1;
    const mine = generation.current[name];
    if (!quiet) change(name, () => ({ status: "loading" }));
    readColumn(ws, name, null).then(
      (page) => {
        if (mine !== generation.current[name]) return;
        setPolicy(page.meta.approval_policy);
        change(name, () => ({
          status: "ready",
          cards: page.data,
          readAt: new Date(),
          next: page.meta.next_cursor,
          more: "idle",
          refresh: "ok",
        }));
      },
      (error: unknown) => mine === generation.current[name] && fail(name, error, quiet),
    );
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: the first read of every column runs once for each workspace.
  useEffect(() => {
    setColumns(START);
    setPolicy(null);
    for (const name of BOARD_COLUMNS) load(name, false);
    return () => {
      for (const name of BOARD_COLUMNS) generation.current[name] += 1;
    };
  }, [ws]);

  return {
    columns,
    /** Whether an approval policy covers the workspace; null until a column has answered. */
    policy,
    reload(names: readonly BoardColumn[]) {
      for (const name of names) load(name, true);
    },
    retry: (name: BoardColumn) => load(name, false),
    loadMore: useMore(ws, columns, change, generation.current, expired),
  };
}
