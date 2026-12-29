import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { z } from "zod";
import type { SessionResolver } from "../../auth/session-check.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, type Scoped } from "../../http/define-route.js";
import type { Logger } from "../../logging/logger.js";
import { type EventHub, MAX_UUID, PAGE, type StreamEvent, type Subscription } from "../../realtime/hub.js";

// The live-update stream of one workspace: its state changes as ids and a state, in the order of the outbox cursor, with
// the cursor as the event id so a reconnect asks for what it missed. The caller is checked before the stream opens, so a
// denial is a plain answer the browser does not retry, again on every tick, and before anything is written, so nothing
// goes to a removed member or a revoked session. A stream lives an hour and then asks the client to reconnect, which
// authenticates again.
const LIFETIME_MS = 3_600_000;
// The checks of one stream are at least this far apart, and an answer older than this lets nothing more be written.
const CHECK_MS = 1_000;
// Streams of one process that may ask the database about their caller at once; the rest gather events meanwhile.
const CHECKS_AT_ONCE = 2;
// A check that has not answered by then has failed, so that it does not keep its place from the other streams.
const CHECK_TIMEOUT_MS = 10_000;
const RECONNECT_MS = 3_000;
const MAX_REPLAY_PAGES = 10;
const MAX_XID = 2n ** 64n - 1n;
const CURSOR = /^(\d{1,20}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

interface Cursor {
  readonly xid: bigint;
  readonly id: string;
}

/** The cursor a client sent, or null when it is not one: a bounded decimal xid above zero and a uuid, nothing else. */
function parseCursor(header: string | undefined): Cursor | null {
  const found = header === undefined ? null : CURSOR.exec(header);
  if (!found) return null;
  const xid = BigInt(found[1] as string);
  return xid === 0n || xid > MAX_XID ? null : { xid, id: (found[2] as string).toLowerCase() };
}

const after = (event: StreamEvent, cursor: Cursor): boolean => {
  const xid = BigInt(event.xid);
  return xid > cursor.xid || (xid === cursor.xid && event.id > cursor.id);
};

/** A write the client did not take within the hub's write timeout: the client has stopped reading. */
class StalledWrite extends Error {}

/** The writes of one stream: each is bounded, so a client that stops reading cannot hold the stream, or its slot, open. */
interface Sink {
  event(message: Parameters<SSEStreamingApi["writeSSE"]>[0]): Promise<void>;
  raw(text: string): Promise<void>;
  readonly aborted: boolean;
  onAbort(listener: () => void): void;
  abort(): void;
}

function bounded(stream: SSEStreamingApi, timeoutMs: number): Sink {
  const within = async (write: Promise<unknown>): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const stalled = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StalledWrite()), timeoutMs);
    });
    try {
      await Promise.race([write, stalled]);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    event: (message) => within(stream.writeSSE(message)),
    raw: (text) => within(stream.write(text)),
    get aborted() {
      return stream.aborted;
    },
    onAbort: (listener) => stream.onAbort(listener),
    abort: () => stream.abort(),
  };
}

interface Context {
  readonly workspaceId: string;
  readonly userId: string;
  readonly headers: Headers;
  readonly scoped: Scoped;
  readonly resolveSession: SessionResolver;
  readonly hub: EventHub;
  readonly logger: Logger;
  readonly now: () => number;
  readonly turn: Turn;
}

type Turn = <T>(gone: AbortSignal, run: () => Promise<T>) => Promise<T | undefined>;

/** The work's own answer, or a failure once it has taken `ms`; the work itself is not stopped. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  const done = new AbortController();
  const late = delay(ms, undefined, { signal: done.signal }).then(() => {
    throw new Error("the stream's check of its caller did not answer in time");
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    done.abort();
  }
}

/** Runs at most `size` callers at once, in the order they came; a caller whose signal aborts leaves without running. */
function turns(size: number): Turn {
  let free = size;
  const waiting: (() => void)[] = [];
  const entered = (gone: AbortSignal): Promise<boolean> =>
    new Promise((resolve) => {
      const enter = () => {
        gone.removeEventListener("abort", leave);
        resolve(true);
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(enter), 1);
        resolve(false);
      };
      waiting.push(enter);
      gone.addEventListener("abort", leave, { once: true });
    });
  return async (gone, run) => {
    if (gone.aborted) return undefined;
    if (free > 0) free -= 1;
    else if (!(await entered(gone))) return undefined;
    try {
      return await within(CHECK_TIMEOUT_MS, run());
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}

const send = (sink: Sink, event: StreamEvent) =>
  event.type === "state"
    ? sink.event({
        event: "post.state_changed",
        id: `${event.xid}:${event.id}`,
        data: JSON.stringify({ post_id: event.postId, variant_id: event.variantId, state: event.state }),
      })
    : sink.event({
        event: "notification.created",
        id: `${event.xid}:${event.id}`,
        data: JSON.stringify({ id: event.id, kind: event.kind }),
      });

/** Where each kind of event has been read to: the two come from two tables, so each has its own cursor. */
interface Cursors {
  state: Cursor;
  notice: Cursor;
}
const both = (at: Cursor): Cursors => ({ state: at, notice: at });

interface ReplayRow {
  xid: string;
  id: string;
  post_id: string;
  variant_id: string;
  state: string;
  /** Set on the one row that ends an answer and carries no event. */
  horizon: string | null;
}

interface NoticeReplayRow {
  xid: string;
  id: string;
  kind: string;
  horizon: string | null;
}

/** A page of one kind of event after a cursor, and the horizon it was read at. */
interface Replayed {
  readonly events: StreamEvent[];
  readonly horizon: string | null;
  readonly full: boolean;
}

const asPage = <R extends { horizon: string | null }>(
  rows: R[],
  make: (row: R) => StreamEvent,
): Replayed => ({
  events: rows.filter((row) => row.horizon === null).map(make),
  horizon: rows.find((row) => row.horizon !== null)?.horizon ?? null,
  full: rows.filter((row) => row.horizon === null).length >= PAGE,
});

/** One page of state changes after the cursor in a fresh tenant scope, or null when the cursor is older than the outbox keeps. */
async function replayPage(context: Context, at: Cursor): Promise<Replayed | null> {
  try {
    const rows = await context.scoped(
      false,
      async (tx) =>
        (
          await tx.query<ReplayRow>("SELECT * FROM app.calendar_events_after($1, $2::xid8, $3::uuid, $4)", [
            context.workspaceId,
            at.xid.toString(),
            at.id,
            PAGE,
          ])
        ).rows,
    );
    return asPage(rows, eventOfRow);
  } catch (error) {
    if ((error as { code?: string }).code === "SH410") return null;
    throw error;
  }
}

/** One page of the caller's own notifications after the cursor. */
async function noticePage(context: Context, at: Cursor): Promise<Replayed> {
  const rows = await context.scoped(
    false,
    async (tx) =>
      (
        await tx.query<NoticeReplayRow>(
          "SELECT * FROM app.notification_events_after($1, $2::xid8, $3::uuid, $4)",
          [context.workspaceId, at.xid.toString(), at.id, PAGE],
        )
      ).rows,
  );
  return asPage(rows, (row) => ({ type: "notice", xid: row.xid, id: row.id, kind: row.kind }));
}

const keyOf = (event: StreamEvent): Cursor => ({ xid: BigInt(event.xid), id: event.id });
const order = (a: Cursor, b: Cursor): number =>
  a.xid === b.xid ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.xid < b.xid ? -1 : 1;

/** The checks of one stream. An event is written only under a yes asked for after the event was taken. */
interface Checks {
  /** Waits its turn, then takes what the check is to cover and asks. Null once the caller may not read or has gone. */
  check<T>(take: () => Promise<T>): Promise<{ readonly taken: T } | null>;
  /** Whether the last yes is recent enough to write on. */
  fresh(): boolean;
}

function checksOf(context: Context, gone: AbortSignal): Checks {
  let asked = Number.NEGATIVE_INFINITY;
  let answered = Number.NEGATIVE_INFINITY;
  return {
    fresh: () => performance.now() - answered < CHECK_MS,
    async check(take) {
      const wait = asked + CHECK_MS - performance.now();
      // The wait rejects only when the stream is gone, which the turn below sees.
      if (wait > 0) await delay(wait, undefined, { signal: gone }).catch(() => undefined);
      const found = await context.turn(gone, async () => {
        const taken = await take();
        asked = performance.now();
        if (!(await stillAllowed(context))) return null;
        answered = performance.now();
        return { taken };
      });
      return found ?? null;
    },
  };
}

/** Writes events taken before the last check, checking again within a long group; false once nothing more may go. */
async function write(
  sink: Sink,
  checks: Checks,
  events: readonly StreamEvent[],
  sent: (event: StreamEvent) => void = () => undefined,
): Promise<boolean> {
  for (const event of events) {
    if (!checks.fresh() && !(await checks.check(async () => undefined))) return false;
    await send(sink, event);
    sent(event);
  }
  return true;
}

/**
 * Sends what the client missed after its cursor, a page at a time, the two kinds of event merged into the one cursor
 * order: a page that came back full reaches only as far as its last row, so nothing beyond the shorter reach is sent
 * until the next page is read from there. A cursor that is too old, or that would take more than a few pages, gets a
 * reset instead: the client fetches again. Null once the caller may not be sent anything more.
 */
async function replay(
  sink: Sink,
  context: Context,
  checks: Checks,
  from: Cursor,
): Promise<Cursors | "reset" | null> {
  let at = from;
  for (let pages = 0; pages < MAX_REPLAY_PAGES; pages += 1) {
    const [state, notice] = await Promise.all([replayPage(context, at), noticePage(context, at)]);
    if (state === null) return "reset";
    const reach = [state, notice]
      .filter((page) => page.full)
      .map((page) => keyOf(page.events.at(-1) as StreamEvent));
    const bound =
      reach.length === 0 ? undefined : reach.reduce((low, next) => (order(next, low) < 0 ? next : low));
    const merged = [...state.events, ...notice.events]
      .filter((event) => bound === undefined || order(keyOf(event), bound) <= 0)
      .sort((a, b) => order(keyOf(a), keyOf(b)));
    // The page was read before this check, so what it holds is not written under an older answer.
    if (merged.length > 0 && !(await checks.check(async () => undefined))) return null;
    if (!(await write(sink, checks, merged))) return null;
    // A short page has seen every row below its horizon, so the stream goes on live from it.
    if (bound === undefined) return { state: liveFrom(state, at), notice: liveFrom(notice, at) };
    at = bound;
  }
  return "reset";
}

const liveFrom = (page: Replayed, at: Cursor): Cursor =>
  page.horizon ? { xid: BigInt(page.horizon) - 1n, id: MAX_UUID } : at;

const eventOfRow = (row: ReplayRow): StreamEvent => ({
  type: "state",
  xid: row.xid,
  id: row.id,
  postId: row.post_id,
  variantId: row.variant_id,
  state: row.state,
});

/** Whether the caller may still read this workspace: the session is live and the member is still in it. */
async function stillAllowed(context: Context): Promise<boolean> {
  const found = await context.resolveSession(context.headers);
  if (found?.session.userId !== context.userId) return false;
  try {
    await context.scoped(false, async () => undefined);
    return true;
  } catch (error) {
    if (error instanceof Refusal && (error.code === "not_found" || error.code === "forbidden")) return false;
    throw error;
  }
}

/** The stream was cut off for falling behind: the client is told to fetch again, then it reconnects. */
async function cutOff(sink: Sink): Promise<void> {
  if (!sink.aborted) await sink.event({ event: "reset", data: "{}" });
}

/** Writes what is queued, under a check asked for after it was taken; false once the stream is to end. */
async function deliver(
  sink: Sink,
  checks: Checks,
  subscription: Subscription,
  at: Cursors,
): Promise<boolean> {
  // Events are taken only once the check may start, so those arriving meanwhile go out with it.
  const checked = await checks.check(() => subscription.next(0));
  if (checked === null) return false;
  const { events, dropped } = checked.taken;
  if (dropped) {
    await cutOff(sink);
    return false;
  }
  // The two kinds are read apart, so the queue's order is not the cursor's, which a reconnect goes on from.
  const news = events.filter((one) => after(one, at[one.type])).sort((a, b) => order(keyOf(a), keyOf(b)));
  return write(sink, checks, news, (event) => {
    at[event.type] = keyOf(event);
  });
}

async function live(
  sink: Sink,
  context: Context,
  checks: Checks,
  subscription: Subscription,
  from: Cursors,
): Promise<void> {
  const at = { ...from };
  const deadline = context.now() + LIFETIME_MS;
  // Streams opened together, as after a restart, must not all ask the database for their caller at the same moment.
  let nextTick = Date.now() + randomInt(context.hub.tickMs);
  while (!sink.aborted) {
    const arrived = await subscription.arrived(Math.max(0, nextTick - Date.now()));
    if (arrived === "dropped") return cutOff(sink);
    if (arrived === "quiet" && Date.now() < nextTick) continue;
    if (!(await deliver(sink, checks, subscription, at))) return;
    if (Date.now() < nextTick) continue;
    nextTick = Date.now() + context.hub.tickMs;
    await sink.raw(": heartbeat\n\n");
    if (context.now() >= deadline) {
      await sink.raw(`retry: ${RECONNECT_MS}\n\n`);
      return;
    }
  }
}

interface Start {
  readonly cursor: Cursor | null;
  /** The visibility horizon when the stream opened. */
  readonly horizon: bigint;
  /** The client sent a cursor that cannot be trusted, so it is told to start again. */
  readonly reset: boolean;
}

/** A client that stopped reading is cut off; any other failure is logged and the client is told only that it failed. */
async function failed(sink: Sink, context: Context, error: unknown): Promise<void> {
  if (error instanceof StalledWrite) {
    context.logger.warn({ event: "event_stream_stalled" }, "a client stopped reading its event stream");
    sink.abort();
    return;
  }
  context.logger.error(
    { event: "event_stream_failed", reason: (error as Error).name },
    "the event stream failed",
  );
  try {
    await sink.event({ event: "error", data: JSON.stringify({ code: "stream_failed" }) });
  } catch (writeError) {
    context.logger.warn(
      { event: "event_stream_error_unsent", reason: (writeError as Error).name },
      "the failure was not sent",
    );
  }
}

async function pump(sink: Sink, context: Context, subscription: Subscription, start: Start): Promise<void> {
  // A stream with no usable cursor starts from now: events committed before it opened are not sent to it.
  const fromNow: Cursor = { xid: start.horizon - 1n, id: MAX_UUID };
  let at = both(start.cursor ?? fromNow);
  const gone = new AbortController();
  // A client that goes away frees its slot at once, not at the next tick.
  sink.onAbort(() => {
    subscription.release();
    gone.abort();
  });
  const checks = checksOf(context, gone.signal);
  try {
    let reset = start.reset;
    if (start.cursor) {
      const replayed = await replay(sink, context, checks, start.cursor);
      if (replayed === null) return;
      reset = replayed === "reset";
      at = replayed === "reset" ? both(fromNow) : replayed;
    }
    if (reset) await sink.event({ event: "reset", data: "{}" });
    await live(sink, context, checks, subscription, at);
  } catch (error) {
    await failed(sink, context, error);
  } finally {
    subscription.release();
  }
}

/** What the stream needs from the app; absent a hub, the app has no stream route. */
export interface EventsOptions {
  readonly events?: EventHub;
  readonly auth: { readonly resolveSession: SessionResolver };
  readonly logger: Logger;
  readonly now?: () => number;
}

export function registerEvents(app: App, options: EventsOptions): void {
  const hub = options.events;
  if (hub === undefined) return;
  const turn = turns(CHECKS_AT_ONCE);
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/events",
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.view", split: true },
    params: z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) }),
    handler: async ({ c, scoped, params }) => {
      const horizon = await scoped(false, async (tx) =>
        BigInt(
          (await tx.query<{ h: string }>("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS h")).rows[0]
            ?.h ?? "0",
        ),
      );
      const userId = c.get("session").userId;
      const subscription = hub.subscribe(params.workspace_id, userId, horizon);
      const sent = c.req.header("last-event-id");
      const parsed = parseCursor(sent);
      // A cursor at or above the horizon cannot have come from this server, so it is as untrusted as a malformed one.
      const cursor = parsed !== null && parsed.xid < horizon ? parsed : null;
      const headers = new Headers(c.req.raw.headers);
      headers.set("x-shoutory-session-peek", "1");
      const context: Context = {
        workspaceId: params.workspace_id,
        userId,
        headers,
        scoped,
        resolveSession: options.auth.resolveSession,
        hub,
        logger: options.logger,
        now: options.now ?? Date.now,
        turn,
      };
      const response = streamSSE(c, (stream) =>
        pump(bounded(stream, hub.writeTimeoutMs), context, subscription, {
          cursor,
          horizon,
          reset: sent !== undefined && cursor === null,
        }),
      );
      response.headers.set("Cache-Control", "no-store");
      response.headers.set("X-Accel-Buffering", "no");
      return response;
    },
  });
}
