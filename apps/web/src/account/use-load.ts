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
  const [version, setVersion] = useState(0);
  // The path the answer on screen belongs to: a path that changed has its answer still to come.
  const [answered, setAnswered] = useState(path);
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  useEffect(() => {
    let current = true;
    void version;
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
          setState({ status: "failed", error });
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
    refresh: () => setVersion((now) => now + 1),
    reload: () => {
      setState({ status: "loading" });
      setVersion((now) => now + 1);
    },
  };
}
