import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, request } from "../../../http/client";

const principalSchema = z.object({
  kind: z.enum(["api_key", "app", "removed"]),
  id: z.string(),
  name: z.string().nullable(),
});
export type Principal = z.infer<typeof principalSchema>;

const rowSchema = z.object({
  at: z.string(),
  request_id: z.string(),
  method: z.string(),
  route: z.string(),
  status: z.number(),
  duration_ms: z.number(),
  tool: z.string().nullable(),
  principal: principalSchema,
  deprecation: z.object({ sunset: z.string(), replacement: z.string() }).optional(),
});
export type CallRow = z.infer<typeof rowSchema>;

export const pageSchema = z.object({
  data: z.array(rowSchema),
  meta: z.object({ next_cursor: z.string().nullable() }),
});

export const STATUS_CLASSES = ["success", "4xx", "5xx"] as const;

export interface Filters {
  readonly principal: string;
  readonly status: string;
}
export const NO_FILTERS: Filters = { principal: "", status: "" };

export type LogState =
  | { status: "loading" }
  | { status: "failed"; error: ApiError }
  | { status: "ready"; rows: CallRow[]; next: string | null; more: "idle" | "busy" | ApiError };

function pathOf(workspace: string, filters: Filters, cursor: string | null): string {
  const query = new URLSearchParams({ limit: "25" });
  if (filters.principal) query.set("principal", filters.principal);
  if (filters.status) query.set("status", filters.status);
  if (cursor) query.set("cursor", cursor);
  return `/api/v1/workspaces/${workspace}/request-log?${query.toString()}`;
}

const readPage = (workspace: string, filters: Filters, cursor: string | null) =>
  request(pageSchema, pathOf(workspace, filters, cursor), { envelope: false });

const asFailure = (error: unknown): ApiError => {
  if (!(error instanceof ApiError)) throw error;
  return error;
};

/** The calls, newest first. A change of filter starts again, and `loadMore` adds the next page. */
export function useRequestLog(workspace: string, filters: Filters) {
  const [state, setState] = useState<LogState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  // Counts the reads that started a list, so an older page that answers late is not added to a newer list.
  const list = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry counter; the filters are read by value.
  useEffect(() => {
    list.current += 1;
    const mine = list.current;
    setState({ status: "loading" });
    readPage(workspace, filters, null).then(
      (page) =>
        mine === list.current &&
        setState({ status: "ready", rows: page.data, next: page.meta.next_cursor, more: "idle" }),
      (error: unknown) => mine === list.current && setState({ status: "failed", error: asFailure(error) }),
    );
  }, [workspace, filters.principal, filters.status, attempt]);

  const loadMore = async () => {
    if (state.status !== "ready" || state.next === null || state.more === "busy") return;
    const mine = list.current;
    setState({ ...state, more: "busy" });
    try {
      const page = await readPage(workspace, filters, state.next);
      if (mine !== list.current) return;
      const rows = [...state.rows, ...page.data];
      setState({ status: "ready", rows, next: page.meta.next_cursor, more: "idle" });
    } catch (error) {
      if (mine === list.current) setState({ ...state, more: asFailure(error) });
    }
  };

  return { state, loadMore, retry: () => setAttempt((n) => n + 1) };
}
