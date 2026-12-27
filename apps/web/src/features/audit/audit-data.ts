import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, request } from "../../http/client";

const rowSchema = z.object({
  id: z.string(),
  at: z.string(),
  actor_kind: z.string(),
  actor_ref: z.string(),
  actor_name: z.string().nullable(),
  actor_deleted: z.boolean(),
  action: z.string(),
  resource_kind: z.string(),
  resource_id: z.string(),
  request_id: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()).catch({}),
  workspace_id: z.string().nullable().optional(),
});
export type AuditRow = z.infer<typeof rowSchema>;

export const pageSchema = z.object({
  data: z.array(rowSchema),
  meta: z.object({ next_cursor: z.string().nullable() }),
});

export interface Filters {
  readonly action: string;
  readonly from: string;
  readonly to: string;
}
export const NO_FILTERS: Filters = { action: "", from: "", to: "" };

export type LogState =
  | { status: "loading" }
  | { status: "failed"; error: ApiError }
  | { status: "ready"; rows: AuditRow[]; next: string | null; more: "idle" | "busy" | "failed" };

const PAGE = 25;

function pathOf(base: string, filters: Filters, cursor: string | null): string {
  const query = new URLSearchParams({ limit: String(PAGE) });
  if (filters.action) query.set("action", filters.action);
  if (filters.from) query.set("from", filters.from);
  if (filters.to) query.set("to", filters.to);
  if (cursor) query.set("cursor", cursor);
  return `${base}?${query.toString()}`;
}

const asFailure = (error: unknown): ApiError =>
  error instanceof ApiError ? error : new ApiError("invalid_response", 0, undefined, { cause: error });

/** The log, newest first, one page at a time: a change of filter starts again, and `loadMore` adds the next page. */
export function useAuditLog(base: string, filters: Filters) {
  const [state, setState] = useState<LogState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const moreBusy = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry counter; the filters are read by value.
  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    request(pageSchema, pathOf(base, filters, null), { envelope: false }).then(
      (page) =>
        live && setState({ status: "ready", rows: page.data, next: page.meta.next_cursor, more: "idle" }),
      (error: unknown) => live && setState({ status: "failed", error: asFailure(error) }),
    );
    return () => {
      live = false;
    };
  }, [base, filters.action, filters.from, filters.to, attempt]);

  const loadMore = useCallback(() => {
    if (state.status !== "ready" || state.next === null || moreBusy.current) return;
    const { rows, next } = state;
    moreBusy.current = true;
    setState({ ...state, more: "busy" });
    request(pageSchema, pathOf(base, filters, next), { envelope: false })
      .then((page) =>
        setState({
          status: "ready",
          rows: [...rows, ...page.data],
          next: page.meta.next_cursor,
          more: "idle",
        }),
      )
      .catch(() => setState({ status: "ready", rows, next, more: "failed" }))
      .finally(() => {
        moreBusy.current = false;
      });
  }, [base, filters, state]);

  return { state, loadMore, retry: () => setAttempt((n) => n + 1) };
}

const verifySchema = z.array(
  z.object({ day: z.string(), state: z.string(), first_broken_id: z.string().optional() }),
);
export type DayAnswer = z.infer<typeof verifySchema>[number];

export const verifyRange = (ws: string, from: string, to: string) =>
  request(verifySchema, `/api/v1/workspaces/${ws}/audit-verify?from=${from}&to=${to}`);

const exportSchema = z.object({
  id: z.string(),
  state: z.string(),
  reason: z.string().nullable().optional(),
  row_count: z.number().nullable().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  expires_at: z.string().nullable().optional(),
});
export type ExportStatus = z.infer<typeof exportSchema>;

export const exportBase = (ws: string) => `/api/v1/workspaces/${ws}/audit-exports`;
export const requestExport = (ws: string, from: string, to: string) =>
  request(exportSchema, exportBase(ws), { method: "POST", body: { from, to } });
export const readExport = (ws: string, id: string) => request(exportSchema, `${exportBase(ws)}/${id}`);
export const exportPageSchema = z.object({
  data: z.array(exportSchema),
  meta: z.object({ next_cursor: z.string().nullable() }),
});
export const listExports = (ws: string, cursor: string | null) =>
  request(exportPageSchema, cursor === null ? exportBase(ws) : `${exportBase(ws)}?cursor=${cursor}`, {
    envelope: false,
  });

const floorPath = (org: string) => `/api/v1/organizations/${org}/audit-retention-floor`;
export const readFloor = (org: string) => request(z.object({ floor_months: z.number() }), floorPath(org));
export const saveFloor = (org: string, months: number) =>
  request(z.object({ months: z.number() }), floorPath(org), { method: "PUT", body: { months } });

export const retentionSchema = z.object({
  months: z.number(),
  floor_months: z.number(),
  effective_months: z.number(),
});
export type Retention = z.infer<typeof retentionSchema>;

const retentionPath = (ws: string) => `/api/v1/workspaces/${ws}/audit-retention`;
export const readRetention = (ws: string) => request(retentionSchema, retentionPath(ws));
export const saveRetention = (ws: string, months: number) =>
  request(z.object({ months: z.number() }), retentionPath(ws), { method: "PUT", body: { months } });
