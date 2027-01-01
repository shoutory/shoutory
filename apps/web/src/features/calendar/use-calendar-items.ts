import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { ApiError, request } from "../../http/client";
import { signInPath } from "../../session/return-to";
import { answerSchema, type CalendarItem } from "./calendar-data";

export type ItemsState =
  | { readonly status: "loading" }
  | {
      readonly status: "done";
      readonly items: readonly CalendarItem[];
      readonly truncated: boolean;
      /** When this answer was read. */
      readonly at: Date;
      /** The address the answer was read from. */
      readonly path: string;
    }
  | { readonly status: "failed"; readonly error: ApiError };

/**
 * The items of one read. A new path ends the read still running, so an answer for a range the person has left is never
 * drawn, and the items already shown stay on screen until the new answer arrives. A read that fails after one that
 * worked keeps the items shown and reports `behind`, so the screen can say how old they are.
 */
export function useCalendarItems(path: string | null) {
  const [state, setState] = useState<ItemsState>({ status: "loading" });
  const [behind, setBehind] = useState(false);
  const [reads, setReads] = useState(0);
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  // The sign-in return address is read when a read fails, so a change of the address alone never starts a read.
  const here = useRef(pathname + search);
  here.current = pathname + search;
  // The range the items on screen were read for: only a failed read of that same range leaves them standing.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    void reads;
    request(answerSchema, path, { signal: controller.signal }).then(
      (answer) => {
        if (controller.signal.aborted) return;
        setBehind(false);
        shown.current = path;
        setState({ status: "done", ...answer, at: new Date(), path });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (!(error instanceof ApiError)) throw error;
        if (error.state === "session_expired") {
          void navigate(signInPath(here.current));
        } else if (shown.current === path) {
          setBehind(true);
        } else {
          setState({ status: "failed", error });
        }
      },
    );
    return () => controller.abort();
  }, [path, reads, navigate]);
  const refetch = useCallback(() => setReads((now) => now + 1), []);
  const reload = useCallback(() => {
    shown.current = null;
    setState({ status: "loading" });
    setBehind(false);
    setReads((now) => now + 1);
  }, []);
  return { state, behind, refetch, reload };
}
