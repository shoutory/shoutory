import { useEffect, useRef, useState } from "react";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import { ApiError, request } from "../../http/client";
import { useSignIn } from "../../session/use-sign-in";

// The rows of an all-clients list, read a page at a time. The server pages by a cursor the last row carries and says
// nothing of how many rows lie beyond: the list never shows a total.
export const pageOf = <T extends z.ZodType>(row: T) =>
  z.object({
    data: z.array(row),
    meta: z.object({ next_cursor: z.string().nullable(), truncated: z.boolean().optional() }),
  });

export const clientRow = z.object({
  workspace_id: z.string(),
  name: z.string(),
  colour: z.string().nullable(),
  needs_check: z.number().int(),
  failed: z.number().int(),
  reconnect: z.number().int().nullable(),
  approvals_waiting: z.number().int(),
  next_post_at: z.string().nullable(),
  last_result_at: z.string().nullable(),
  channel_health: z.enum(["ok", "degraded", "failing"]).nullable(),
});
export type ClientRow = z.infer<typeof clientRow>;

export const approvalRow = z.object({
  workspace_id: z.string(),
  workspace_name: z.string(),
  workspace_colour: z.string().nullable(),
  request_id: z.string(),
  kind: z.enum(["publish", "edit", "delete", "budget"]),
  version_no: z.number().int(),
  created_at: z.string(),
  may_decide: z.boolean(),
  stale: z.boolean(),
  preview: z.string(),
  channels: z.array(z.string()),
  ai_assisted: z.literal(true).optional(),
});
export type ApprovalRow = z.infer<typeof approvalRow>;

export const channelRow = z.object({
  workspace_id: z.string(),
  channel_id: z.string(),
  workspace_name: z.string(),
  workspace_colour: z.string().nullable(),
  display_name: z.string(),
  nickname: z.string().nullable(),
  provider_id: z.string(),
  provider_name: z.string(),
  secret_kind: z.enum(["bot_token", "webhook_url"]).nullable(),
  connection_state: z.string(),
  reconnect_deadline: z.string().nullable(),
  token_expires_at: z.string().nullable(),
  can_reconnect: z.boolean(),
});
export type ChannelRow = z.infer<typeof channelRow>;

const calendarItem = z.object({
  workspace_id: z.string(),
  workspace_name: z.string(),
  workspace_colour: z.string().nullable(),
  variant_id: z.string(),
  post_id: z.string(),
  due_at: z.string(),
  local_due: z.string(),
  due_tz: z.string(),
  state: z.string(),
  excerpt: z.string().nullable(),
  unscheduled_change: z.boolean().optional(),
});
export type CalendarItem = z.infer<typeof calendarItem>;

export const calendarAnswer = z.object({ items: z.array(calendarItem), truncated: z.boolean() });

/** Seven days from the viewer's today, stepped by calendar days so a daylight-saving change moves neither end. */
export function weekRange(offset: number, zone: string, now: Date): { from: string; to: string } {
  const first = Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO(zone)
    .toPlainDate()
    .add({ days: 7 * offset });
  const at = (day: Temporal.PlainDate) => day.toZonedDateTime(zone).toInstant().toString();
  return { from: at(first), to: at(first.add({ days: 7 })) };
}

export type ListState<T> =
  | { status: "loading" }
  | { status: "failed"; error: ApiError }
  | { status: "ready"; rows: T[]; next: string | null; truncated: boolean; more: "idle" | "busy" | "failed" };

const withCursor = (path: string, cursor: string) =>
  `${path}${path.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}`;

/**
 * The first page of `path`, and the pages after it on request. A path that changes (a new search) is read again and
 * the rows on screen stay until the answer comes; an answer to an older path is dropped.
 */
export function usePagedList<T>(
  page: z.ZodType<{ data: T[]; meta: { next_cursor: string | null; truncated?: boolean | undefined } }>,
  path: string,
) {
  const [state, setState] = useState<ListState<T>>({ status: "loading" });
  const [pending, setPending] = useState(false);
  const [round, setRound] = useState(0);
  const generation = useRef(0);
  const expired = useSignIn();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` is the read-again counter; `expired` follows the location.
  useEffect(() => {
    generation.current += 1;
    const mine = generation.current;
    setPending(true);
    request(page, path, { envelope: false }).then(
      (answer) => {
        if (mine !== generation.current) return;
        setPending(false);
        setState({
          status: "ready",
          rows: answer.data,
          next: answer.meta.next_cursor,
          truncated: answer.meta.truncated === true,
          more: "idle",
        });
      },
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (mine !== generation.current) return;
        setPending(false);
        if (error.state === "session_expired") expired();
        else setState({ status: "failed", error });
      },
    );
  }, [page, path, round]);
  const showMore = () => {
    if (state.status !== "ready" || state.next === null || state.more === "busy") return;
    const mine = generation.current;
    const { next } = state;
    setState({ ...state, more: "busy" });
    request(page, withCursor(path, next), { envelope: false }).then(
      (answer) => {
        if (mine !== generation.current) return;
        setState((now) =>
          now.status === "ready"
            ? { ...now, rows: [...now.rows, ...answer.data], next: answer.meta.next_cursor, more: "idle" }
            : now,
        );
      },
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (mine !== generation.current) return;
        if (error.state === "session_expired") expired();
        setState((now) => (now.status === "ready" ? { ...now, more: "failed" } : now));
      },
    );
  };
  const retry = () => {
    setState({ status: "loading" });
    setRound((now) => now + 1);
  };
  return { state, pending, showMore, retry, refresh: () => setRound((now) => now + 1) };
}
