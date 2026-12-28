import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import type { ZodType } from "zod";
import { ApiError, request } from "../http/client";
import { signInPath } from "../session/return-to";

export type Loaded<T> =
  | { readonly status: "loading" }
  | { readonly status: "done"; readonly data: T }
  | { readonly status: "failed"; readonly error: ApiError };

/** Reads nothing, for a block the person may not see and that is therefore never drawn. */
export const unasked = <T>(): Promise<T> => new Promise<T>(() => undefined);

// A public read never ends a session: a 401 there is a failed read, so the sign-in page is not sent to itself.
export const asPublic = <T>(read: Promise<T>): Promise<T> =>
  read.catch((error: unknown) => {
    if (error instanceof ApiError && error.state === "session_expired") {
      throw new ApiError("invalid_response", 200);
    }
    throw error;
  });

// Which read is wanted, and who waits for it: a waiter is told when the latest read has ended, however it ended.
function useReads() {
  // `keep` names the path whose answer on screen stays when the next read of it fails.
  const [version, setVersion] = useState<{ n: number; keep: string | null }>({ n: 0, keep: null });
  const [waiting] = useState(() => {
    const told: (() => void)[] = [];
    return {
      tell: () => {
        for (const one of told.splice(0)) one();
      },
      until: (ask: () => void) =>
        new Promise<void>((done) => {
          told.push(done);
          ask();
        }),
    };
  });
  const again = (keep: string | null) => setVersion((now) => ({ n: now.n + 1, keep }));
  return { version, again, waiting };
}

export function useLoad<T>(
  schema: ZodType<T>,
  path: string,
  stamp = 0,
  read: (schema: ZodType<T>, path: string) => Promise<T> = request,
) {
  const [state, setState] = useState<Loaded<T>>({ status: "loading" });
  const { version, again, waiting } = useReads();
  // The path the answer on screen belongs to: a path that changed has its answer still to come.
  const [answered, setAnswered] = useState(path);
  const [missed, setMissed] = useState(false);
  const navigate = useNavigate();
  // Read through a ref: a new filter or date in the address is no reason to ask for this again.
  const { pathname, search } = useLocation();
  const here = useRef("");
  here.current = pathname + search;
  useEffect(() => {
    let current = true;
    void stamp;
    read(schema, path).then(
      (data) => {
        if (!current) return;
        waiting.tell();
        setState({ status: "done", data });
        setAnswered(path);
        setMissed(false);
      },
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (!current) return;
        waiting.tell();
        setAnswered(path);
        // A read on a timer takes nobody off their page, where they may be typing: their own next action does.
        if (error.state === "session_expired" && version.keep !== path) {
          void navigate(signInPath(here.current));
        } else {
          setMissed(version.keep === path);
          setState((now) =>
            version.keep === path && now.status === "done" ? now : { status: "failed", error },
          );
        }
      },
    );
    return () => {
      current = false;
    };
  }, [schema, path, version, stamp, read, navigate, waiting]);
  return {
    state,
    /** The path changed and its answer has not come: the data on screen is the answer to the one before. */
    pending: answered !== path,
    /** The last refresh on a timer failed, so what is on screen is the answer to an earlier read. */
    missed,
    replace: (data: T) => setState({ status: "done", data }),
    refresh: () => waiting.until(() => again(null)),
    /** A refresh on a timer: a read that fails leaves the last answer, and the next tick asks again. */
    poll: () => again(path),
    reload: () => {
      setState({ status: "loading" });
      again(null);
    },
  };
}
