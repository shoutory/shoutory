import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, request } from "../../http/client";
import { useLiveStream } from "../../live/live-stream";
import { useSignIn } from "../../session/use-sign-in";
import { type Notice, noticePageSchema, type Shown } from "./notice-items";

type Page = z.infer<typeof noticePageSchema>;

export type NoticeList =
  | { status: "loading" }
  | { status: "failed"; error: ApiError }
  | {
      status: "ready";
      rows: Notice[];
      next: string | null;
      more: "idle" | "busy" | "failed";
      asOf: Date;
      // What the first page could see, as the server stated it with the page.
      snapshot: string | null;
    };

export function shownOf(state: NoticeList): Shown | undefined {
  if (state.status !== "ready" || state.snapshot === null) return undefined;
  const newest = state.rows[0];
  return newest === undefined ? undefined : { at: newest.created_at, snapshot: state.snapshot };
}

const base = (ws: string) => `/api/v1/workspaces/${ws}/notifications`;
const readPage = (path: string, limit: number, cursor?: string) =>
  request(
    noticePageSchema,
    `${path}?limit=${limit}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`,
    {
      envelope: false,
    },
  );

const firstPage = (page: Page): NoticeList => ({
  status: "ready",
  rows: page.data,
  next: page.meta.next_cursor,
  more: "idle",
  asOf: new Date(),
  snapshot: page.meta.snapshot ?? null,
});

/**
 * The reader's notifications, newest first, one page at a time. The first page is read while `active`, again on every
 * call of `refresh` (the old rows stay on screen until the new ones come, and a failed read leaves them with their time),
 * and a later page is added by `loadMore`.
 */
export function useNotices(ws: string, limit: number, active = true) {
  const [state, setState] = useState<NoticeList>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const moreBusy = useRef(false);
  const expired = useSignIn();

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry counter; `expired` follows the location.
  useEffect(() => {
    if (!active) return;
    let live = true;
    readPage(base(ws), limit).then(
      (page) => live && setState(firstPage(page)),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (!live) return;
        if (error.state === "session_expired") expired();
        else setState((now) => (now.status === "ready" ? now : { status: "failed", error }));
      },
    );
    return () => {
      live = false;
    };
  }, [ws, limit, active, attempt]);

  const loadMore = () => {
    if (state.status !== "ready" || state.next === null || moreBusy.current) return;
    moreBusy.current = true;
    setState({ ...state, more: "busy" });
    readPage(base(ws), limit, state.next).then(
      (page) => {
        moreBusy.current = false;
        setState((now) => {
          if (now.status !== "ready") return now;
          const known = new Set(now.rows.map((one) => one.id));
          const fresh = page.data.filter((one) => !known.has(one.id));
          return { ...now, rows: [...now.rows, ...fresh], next: page.meta.next_cursor, more: "idle" };
        });
      },
      (error: unknown) => {
        moreBusy.current = false;
        setState((now) => (now.status === "ready" ? { ...now, more: "failed" } : now));
        if (!(error instanceof ApiError)) throw error;
        if (error.state === "session_expired") expired();
      },
    );
  };
  const refresh = useCallback(() => setAttempt((now) => now + 1), []);
  const retry = () => {
    setState({ status: "loading" });
    refresh();
  };
  return { state, loadMore, retry, refresh };
}

export const countSchema = z.object({ unread: z.number().int().min(0) });

/** How many items the reader has not read, from the server; null until the first answer, and kept when a read fails. */
export function useUnreadCount(ws: string) {
  const [unread, setUnread] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the refresh counter.
  useEffect(() => {
    let live = true;
    request(countSchema, `${base(ws)}/count`).then(
      (answer) => live && setUnread(answer.unread),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
      },
    );
    return () => {
      live = false;
    };
  }, [ws, attempt]);
  const refresh = useCallback(() => setAttempt((now) => now + 1), []);
  return { unread, refresh };
}

const changedSchema = z.object({ changed: z.number().int().min(0) });

/**
 * Marks items read, and only the server's answer changes what is shown: `after` runs when it has answered, and a refused
 * mark leaves everything as it was and says so in `failed`.
 */
export function useMarkRead(ws: string, after: (changed: number) => void) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<ApiError | null>(null);
  const [changed, setChanged] = useState<number | null>(null);
  const expired = useSignIn();
  const run = async (key: string, path: string, body?: object) => {
    if (busy.has(key)) return;
    setBusy((now) => new Set(now).add(key));
    setFailed(null);
    try {
      const answer = await request(changedSchema, path, { method: "POST", ...(body ? { body } : {}) });
      setChanged(answer.changed);
      after(answer.changed);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.state === "session_expired") expired();
      else setFailed(error);
    } finally {
      setBusy((now) => {
        const next = new Set(now);
        next.delete(key);
        return next;
      });
    }
  };
  return {
    busy,
    failed,
    changed,
    markOne: (id: string) => run(id, `${base(ws)}/${id}/read`),
    markAll: (shown: Shown) => run("all", `${base(ws)}/read`, { up_to: shown.at, snapshot: shown.snapshot }),
  };
}

/** Reads again when a notification arrives or the screen is told its data is out of date; true while there is a stream. */
export function useRefreshOnNotice(refresh: () => void): boolean {
  const live = useLiveStream();
  const { subscribe } = live;
  const again = useRef(refresh);
  again.current = refresh;
  useEffect(() => {
    const run = () => again.current();
    return subscribe({ notice: run, refetch: run });
  }, [subscribe]);
  return live.enabled;
}
