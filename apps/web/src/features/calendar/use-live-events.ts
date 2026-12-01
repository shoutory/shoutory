import { useEffect, useRef, useState } from "react";

const DEBOUNCE_MS = 500;
const NOT_OPEN_MS = 10_000;
const POLL_MS = 30_000;
// EventSource.CLOSED: the browser gave up (a refusal such as the sixth tab's 429) and will not try again by itself.
const CLOSED = 2;
const OPEN = 1;

interface StreamEvents {
  /** A state changed: ask again after a short wait. */
  changed: () => void;
  /** The stream says what it holds is out of date: ask at once. */
  reset: () => void;
  opened: () => void;
  /** The stream is closed, or was not open in time. */
  lost: () => void;
}

// One stream. `alive` is false once a newer stream replaced it or the screen was left, and an event of such a stream is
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
  stream.addEventListener("reset", ifAlive(on.reset));
  return { stream, stop: () => clearTimeout(notOpen) };
}

// The stream, the poll that runs while it is lost, and the window events; returns what ends them all.
function start(workspace: string, refetch: () => void, setStale: (stale: boolean) => void): () => void {
  let current: ReturnType<typeof connect> | null = null;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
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
        changed: () => {
          clearTimeout(debounce);
          debounce = setTimeout(refetch, DEBOUNCE_MS);
        },
        reset: refetch,
        opened: () => {
          stopPoll();
          setStale(false);
        },
        lost: () => {
          setStale(true);
          poll ??= setInterval(() => {
            open();
            refetch();
          }, POLL_MS);
        },
      },
      (stream) => current?.stream === stream,
    );
  };
  const back = () => document.visibilityState !== "hidden" && refetch();
  open();
  window.addEventListener("focus", refetch);
  window.addEventListener("online", refetch);
  document.addEventListener("visibilitychange", back);
  return () => {
    current?.stream.close();
    current?.stop();
    current = null;
    clearTimeout(debounce);
    stopPoll();
    window.removeEventListener("focus", refetch);
    window.removeEventListener("online", refetch);
    document.removeEventListener("visibilitychange", back);
  };
}

/**
 * Keeps the calendar current from the workspace's event stream. The stream opens first; an event asks for the range again
 * after a short wait (the event holds ids and a state, not what to draw), a reset, the window coming back and the network
 * returning ask at once. A stream that is closed, or not open within 10 seconds, makes `stale` true; while it is, the range
 * is read every 30 seconds and the stream is tried again each time. Leaving the screen or the workspace closes it, and an
 * event of a stream that was left is ignored.
 */
export function useLiveEvents(workspace: string, onRefetch: () => void): { stale: boolean } {
  const [stale, setStale] = useState(false);
  const refetch = useRef(onRefetch);
  refetch.current = onRefetch;
  useEffect(() => {
    setStale(false);
    return start(workspace, () => refetch.current(), setStale);
  }, [workspace]);
  return { stale };
}
