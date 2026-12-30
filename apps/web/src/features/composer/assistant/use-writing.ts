import { useEffect, useRef, useState } from "react";
import { ApiError, uuidv7 } from "../../../http/client";
import type { Doc } from "../composer-data";
import {
  type Box,
  boxId,
  boxText,
  canUndo,
  followParts,
  type Undoable,
  undone,
  use as written,
} from "./boxes";
import {
  type Answer,
  type Asked,
  acceptAnswer,
  failureOf,
  runWriting,
  type Sent,
  sameRequest,
  sentAs,
  stillOpen,
} from "./writing-api";

export interface Item {
  /** The channel a fitted post is for; none for a request on the box itself. */
  channelId?: string | undefined;
  /** For a fitted post: the variants it was asked for. */
  keys?: readonly string[] | undefined;
  sent: Sent;
  /** The figure that was on the screen when it was last sent. */
  maxCost: number;
  status: "waiting" | "running" | "done" | "failed";
  failure?: ApiError | undefined;
  answer?: Answer | undefined;
  /** The suggestion as the person may have edited it. */
  draft: string;
  using?: boolean;
  useFailure?: ApiError | undefined;
}

interface Ask {
  channelId?: string | undefined;
  keys?: readonly string[] | undefined;
  asked: Asked;
  maxCost: number;
}

// What an earlier request of the same text is replaced by: the same action, language and channel.
const kindOf = ({ sent, channelId }: Item) =>
  JSON.stringify([sent.action, sent.language ?? null, channelId ?? null]);

const mayAnswer = (one: Item) => one.failure === undefined || stillOpen(failureOf(one.failure));

/** The requests, suggestions and Undos of one text. */
export interface Session {
  items: readonly Item[];
  /** By the channel fitted, or "" for the box itself. */
  undos: Readonly<Record<string, Undoable>>;
}

const EMPTY: Session = { items: [], undos: {} };

export const isBusy = (session: Session) =>
  session.items.some((one) => one.status === "waiting" || one.status === "running");

type Sessions = Readonly<Record<string, Session>>;

// An Undo lasts until the words it brought are edited.
function withoutEnded(sessions: Sessions, doc: Doc): Sessions {
  let changed = false;
  const next = Object.entries(sessions).map(([id, session]) => {
    const undos = Object.entries(session.undos);
    const live = undos.filter(([, undo]) => canUndo(doc, undo));
    if (live.length === undos.length) return [id, session] as const;
    changed = true;
    return [id, { ...session, undos: Object.fromEntries(live) }] as const;
  });
  return changed ? Object.fromEntries(next) : sessions;
}

function useSessions(doc: Doc) {
  const [sessions, setSessions] = useState<Sessions>({});
  useEffect(() => setSessions((now) => withoutEnded(now, doc)), [doc]);
  const change = (id: string, make: (session: Session) => Session) =>
    setSessions((now) => ({ ...now, [id]: make(now[id] ?? EMPTY) }));
  const patch = (id: string, requestId: string, with_: Partial<Item>) =>
    change(id, (session) => ({
      ...session,
      items: session.items.map((one) => (one.sent.request_id === requestId ? { ...one, ...with_ } : one)),
    }));
  return { sessionOf: (id: string) => sessions[id] ?? EMPTY, change, patch };
}
type Store = ReturnType<typeof useSessions>;

// Nothing is sent or written once the composer is gone.
function useAlive() {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

function useRequests(workspace: string, store: Store, onPriceChanged: () => void) {
  const [blocked, setBlocked] = useState<ApiError | null>(null);
  const alive = useAlive();
  const run = async (id: string, sent: Sent, maxCost: number) => {
    store.patch(id, sent.request_id, { status: "running", failure: undefined });
    try {
      const answer = await runWriting(workspace, sent, maxCost);
      store.patch(id, sent.request_id, { status: "done", answer, draft: answer.text });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      store.patch(id, sent.request_id, { status: "failed", failure: error });
      if (failureOf(error) === "blocked") setBlocked(error);
      if (failureOf(error) === "price_changed") onPriceChanged();
    }
  };

  // One request after another, so that one failure leaves the others.
  const start = async (id: string, asks: readonly Ask[]) => {
    const before = store.sessionOf(id).items;
    const open = before.flatMap((one) => (one.failure && mayAnswer(one) ? [one.sent] : []));
    const items = asks.map(
      ({ channelId, keys, asked, maxCost }): Item => ({
        channelId,
        keys,
        maxCost,
        sent: sentAs(asked, open),
        status: "waiting",
        draft: "",
      }),
    );
    // An answer paid for stays until it is used or discarded, and so does a request that may still bring one.
    const replaced = new Set(items.map(kindOf));
    const kept = before.filter((one) => !replaced.has(kindOf(one)) && mayAnswer(one));
    store.change(id, (session) => ({ ...session, items: [...items, ...kept] }));
    for (const item of items) {
      if (!alive.current) return;
      await run(id, item.sent, item.maxCost);
    }
  };

  // `shownCost` is the figure on the screen now; where none is shown, the last one that was.
  const retry = (id: string, item: Item, shownCost: number | undefined) => {
    const kept = item.failure !== undefined && sameRequest(failureOf(item.failure));
    const sent = kept ? item.sent : { ...item.sent, request_id: uuidv7() };
    const maxCost = shownCost ?? item.maxCost;
    store.patch(id, item.sent.request_id, { sent, maxCost });
    void run(id, sent, maxCost);
  };

  return { alive, blocked, clearBlocked: () => setBlocked(null), start, retry };
}

export function useWriting(args: {
  workspace: string;
  doc: Doc;
  onUpdate: (change: (now: Doc) => Doc) => void;
  /** A request was refused because it now costs more than was shown. */
  onPriceChanged: () => void;
}) {
  const { workspace, doc, onUpdate } = args;
  const store = useSessions(doc);
  const { alive, ...requests } = useRequests(workspace, store, args.onPriceChanged);
  const docRef = useRef(doc);
  docRef.current = doc;
  // Every document is shown to it, the panel open or closed, so no move or removal passes unseen.
  const [follow] = useState(followParts);
  const lines = useRef(follow(doc));
  lines.current = follow(doc);
  const idOf = (box: Box) => boxId(lines.current, box);
  const without = (items: readonly Item[], item: Item) =>
    items.filter((one) => one.sent.request_id !== item.sent.request_id);

  const take = async (id: string, box: Box, item: Item) => {
    const { answer, draft, channelId, sent } = item;
    if (!answer) return;
    store.patch(id, sent.request_id, { using: true, useFailure: undefined });
    try {
      await acceptAnswer(workspace, answer.id);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      store.patch(id, sent.request_id, { using: false, useFailure: error });
      return;
    }
    // The post may have changed while the answer was marked as used: its place must still be there.
    const now = docRef.current;
    if (!alive.current || boxText(now, box) === undefined || idOf(box) !== id) return;
    const taken = { text: draft, generationId: answer.id, asItCame: draft === answer.text, keys: item.keys };
    const { undo } = written(now, box, taken);
    onUpdate((latest) => written(latest, box, taken).next);
    store.change(id, (session) => ({
      items: without(session.items, item),
      undos: { ...session.undos, [channelId ?? ""]: undo },
    }));
  };

  const undo = (id: string, target: string) => {
    const held = store.sessionOf(id).undos[target];
    if (!held) return;
    onUpdate((now) => undone(now, held));
    store.change(id, (session) => {
      const { [target]: _gone, ...undos } = session.undos;
      return { ...session, undos };
    });
  };

  return {
    ...requests,
    idOf,
    sessionOf: store.sessionOf,
    take,
    undo,
    discard: (id: string, item: Item) =>
      store.change(id, (session) => ({ ...session, items: without(session.items, item) })),
    edit: (id: string, item: Item, draft: string) => store.patch(id, item.sent.request_id, { draft }),
  };
}

export type Writing = ReturnType<typeof useWriting>;
