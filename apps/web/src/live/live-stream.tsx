import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";

const DEBOUNCE_MS = 500;
const NOT_OPEN_MS = 10_000;
const POLL_MS = 30_000;
// EventSource.CLOSED: the browser gave up (a refusal such as the sixth tab's 429) and will not try again by itself.
const CLOSED = 2;
const OPEN = 1;

/** What a screen does when the stream says something changed. Every handler is optional. */
export interface LiveListener {
  /** A state changed: ask again. The stream has already waited a moment, so a burst arrives as one call. */
  readonly changed?: () => void;
  /** A notification for this person arrived: ask again. */
  readonly notice?: () => void;
  /** What the screen holds is out of date, or the stream is lost and is being polled, or the window came back. */
  readonly refetch?: () => void;
}

export interface LiveStream {
  /** The stream is closed, or was not open in time. False while there is no stream at all. */
  readonly stale: boolean;
  /** The workspace has a stream for this person. A role that cannot see its posts has none and relies on `refetch`. */
  readonly enabled: boolean;
  subscribe(listener: LiveListener): () => void;
}

const NONE: LiveStream = { stale: false, enabled: false, subscribe: () => () => undefined };
const LiveContext = createContext<LiveStream>(NONE);

/** The one stream of this tab and workspace, shared by every screen that follows it. */
export const useLiveStream = (): LiveStream => useContext(LiveContext);

interface StreamEvents {
  changed: () => void;
  notice: () => void;
  reset: () => void;
  opened: () => void;
  /** The stream is closed, or was not open in time. */
  lost: () => void;
}

// One stream. `alive` is false once a newer stream replaced it or the provider went away, and an event of such a stream is
// dropped.
function connect(workspace: string, on: StreamEvents, alive: (stream: EventSource) => boolean) {
  const stream = new EventSource(`/api/v1/workspaces/${workspace}/events`);
  const ifAlive = (run: () => void) => () => alive(stream) && run();
  let notOpen: ReturnType<typeof setTimeout> | undefined;
  // Every moment the stream is not open starts the count again, so a stream that drops after it was open goes stale too.
  // The browser retries and errors again while it is down; those errors must not push the count back.
  let counting = false;
  const arm = () => {
    if (counting) return;
    counting = true;
    notOpen = setTimeout(
      ifAlive(() => stream.readyState !== OPEN && on.lost()),
      NOT_OPEN_MS,
    );
  };
  arm();
  stream.onopen = ifAlive(() => {
    clearTimeout(notOpen);
    counting = false;
    on.opened();
  });
  stream.onerror = ifAlive(() => {
    if (stream.readyState === CLOSED) on.lost();
    else arm();
  });
  stream.addEventListener("post.state_changed", ifAlive(on.changed));
  stream.addEventListener("notification.created", ifAlive(on.notice));
  stream.addEventListener("reset", ifAlive(on.reset));
  return { stream, stop: () => clearTimeout(notOpen) };
}

interface Dispatch {
  changed: () => void;
  notice: () => void;
  refetch: () => void;
}

// The stream, the poll that runs while it is lost, and the window events; returns what ends them all.
function start(workspace: string, dispatch: Dispatch, setStale: (stale: boolean) => void): () => void {
  let current: ReturnType<typeof connect> | null = null;
  const debounced = new Map<keyof Dispatch, ReturnType<typeof setTimeout>>();
  let poll: ReturnType<typeof setInterval> | undefined;
  const later = (name: "changed" | "notice") => () => {
    clearTimeout(debounced.get(name));
    debounced.set(name, setTimeout(dispatch[name], DEBOUNCE_MS));
  };
  const stopPoll = () => {
    clearInterval(poll);
    poll = undefined;
  };
  const open = () => {
    current?.stream.close();
    current?.stop();
    current = connect(
      workspace,
      {
        changed: later("changed"),
        notice: later("notice"),
        reset: dispatch.refetch,
        opened: () => {
          stopPoll();
          setStale(false);
        },
        lost: () => {
          setStale(true);
          poll ??= setInterval(() => {
            open();
            dispatch.refetch();
          }, POLL_MS);
        },
      },
      (stream) => current?.stream === stream,
    );
  };
  const refetch = () => dispatch.refetch();
  const back = () => document.visibilityState !== "hidden" && dispatch.refetch();
  open();
  window.addEventListener("focus", refetch);
  window.addEventListener("online", refetch);
  document.addEventListener("visibilitychange", back);
  return () => {
    current?.stream.close();
    current?.stop();
    current = null;
    for (const timer of debounced.values()) clearTimeout(timer);
    stopPoll();
    window.removeEventListener("focus", refetch);
    window.removeEventListener("online", refetch);
    document.removeEventListener("visibilitychange", back);
  };
}

/**
 * Holds the one event stream of a workspace for the whole tab. It opens first; an event asks the screens that follow it to
 * read again after a short wait (the event holds ids and a kind, not what to draw), a reset, the window coming back and
 * the network returning ask at once. A stream that is closed, or not open within 10 seconds, makes `stale` true; while it
 * is, the screens are asked every 30 seconds and the stream is tried again each time. Switching workspace closes it and
 * opens another; with `enabled` false there is none.
 */
export function LiveStreamProvider({
  workspace,
  enabled,
  children,
}: {
  workspace: string | undefined;
  enabled: boolean;
  children: ReactNode;
}) {
  const [stale, setStale] = useState(false);
  const listeners = useRef(new Set<LiveListener>());
  // A browser with no event stream is a role with none: its screens read again when the window returns.
  const live = workspace !== undefined && enabled && typeof EventSource !== "undefined";
  useEffect(() => {
    setStale(false);
    if (!live) return;
    const each = (name: keyof Dispatch) => () => {
      for (const listener of [...listeners.current]) listener[name]?.();
    };
    return start(
      workspace,
      { changed: each("changed"), notice: each("notice"), refetch: each("refetch") },
      setStale,
    );
  }, [live, workspace]);
  const value = useMemo<LiveStream>(
    () => ({
      stale,
      enabled: live,
      subscribe(listener) {
        listeners.current.add(listener);
        return () => void listeners.current.delete(listener);
      },
    }),
    [stale, live],
  );
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
