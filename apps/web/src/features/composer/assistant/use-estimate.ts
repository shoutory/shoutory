import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../../http/client";
import { type Estimate, failureOf, readEstimate, type Wanted } from "./writing-api";

const TYPING_MS = 1000;

export type Priced =
  | { status: "loading" }
  | { status: "ready"; figures: Estimate }
  | { status: "blocked" | "too_long" | "failed"; error: ApiError };

type Held = { box: string | null; priced: Priced };

// What the panel shows after one read; `before` is what it showed until now.
async function readPriced(
  workspace: string,
  wanted: Wanted,
  signal: AbortSignal,
): Promise<(before: Held, box: string) => Held> {
  try {
    const figures = await readEstimate(workspace, wanted, signal);
    return (_before, box) => ({ box, priced: { status: "ready", figures } });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const failure = failureOf(error);
    const status = failure === "blocked" || failure === "too_long" ? failure : "failed";
    // Asked too often: the figure already shown still stands.
    const stands = (before: Held, box: string) =>
      error.code === "too_many_requests" && before.box === box && before.priced.status === "ready";
    return (before, box) => (stands(before, box) ? before : { box, priced: { status, error } });
  }
}

/**
 * What a request would cost and whose key would pay: read as the panel opens on a text, and again a second after its
 * words stop changing. An answer to words that are no longer there is dropped.
 */
export function useEstimate(args: {
  workspace: string;
  /** The text the panel stands on; none while it is closed. */
  box: string | null;
  wanted: Wanted | null;
  onRead: () => void;
}): { priced: Priced; retry: () => void } {
  const { workspace, box } = args;
  const [held, setHeld] = useState<Held>({ box: null, priced: { status: "loading" } });
  const [tries, setTries] = useState(0);
  const latest = useRef(args);
  latest.current = args;
  const opened = useRef<string | null>(null);
  const key = box === null || args.wanted === null ? null : JSON.stringify([box, args.wanted, tries]);

  useEffect(() => {
    if (key === null) {
      opened.current = null;
      return;
    }
    const { box: on, wanted } = latest.current;
    if (wanted === null || on === null) return;
    const abort = new AbortController();
    const read = async () => {
      latest.current.onRead();
      const next = await readPriced(workspace, wanted, abort.signal);
      if (!abort.signal.aborted) setHeld((before) => next(before, on));
    };
    // Only typing waits: a text just opened, and Try again, are read at once.
    const shown = JSON.stringify([on, tries]);
    const timer = setTimeout(() => void read(), opened.current === shown ? TYPING_MS : 0);
    opened.current = shown;
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [key, tries, workspace]);

  const priced: Priced = held.box === box ? held.priced : { status: "loading" };
  return { priced, retry: () => setTries((now) => now + 1) };
}
