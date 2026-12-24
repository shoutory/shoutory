import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import type { ZodType } from "zod";
import { ApiError, request } from "../http/client";

export type Loaded<T> =
  | { readonly status: "loading" }
  | { readonly status: "done"; readonly data: T }
  | { readonly status: "failed"; readonly error: ApiError };

export function useLoad<T>(
  schema: ZodType<T>,
  path: string,
  stamp = 0,
  read: (schema: ZodType<T>, path: string) => Promise<T> = request,
) {
  const [state, setState] = useState<Loaded<T>>({ status: "loading" });
  // `keep` names the path whose answer on screen stays when the next read of it fails.
  const [version, setVersion] = useState<{ n: number; keep: string | null }>({ n: 0, keep: null });
  const again = (keep: string | null) => setVersion((now) => ({ n: now.n + 1, keep }));
  // The path the answer on screen belongs to: a path that changed has its answer still to come.
  const [answered, setAnswered] = useState(path);
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  useEffect(() => {
    let current = true;
    void stamp;
    read(schema, path).then(
      (data) => {
        if (!current) return;
        setState({ status: "done", data });
        setAnswered(path);
      },
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (!current) return;
        setAnswered(path);
        if (error.state === "session_expired") {
          void navigate(`/sign-in?return-to=${encodeURIComponent(pathname + search)}`);
        } else {
          setState((now) =>
            version.keep === path && now.status === "done" ? now : { status: "failed", error },
          );
        }
      },
    );
    return () => {
      current = false;
    };
  }, [schema, path, version, stamp, read, navigate, pathname, search]);
  return {
    state,
    /** The path changed and its answer has not come: the data on screen is the answer to the one before. */
    pending: answered !== path,
    replace: (data: T) => setState({ status: "done", data }),
    refresh: () => again(null),
    /** A refresh on a timer: a read that fails leaves the last answer, and the next tick asks again. */
    poll: () => again(path),
    reload: () => {
      setState({ status: "loading" });
      again(null);
    },
  };
}
