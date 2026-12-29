import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { Refusal } from "../errors/refusal.js";
import type { Logger } from "../logging/logger.js";
import { startListener } from "./listener.js";
import { createWakeGate } from "./wake-gate.js";

// The live-update hub of one process. One reader follows the outbox for every workspace under the system purpose of the
// calendar and hands each event to the streams of its workspace in memory; a stream never reads the database for events.
// The caps are per instance: the per-person caps are that many streams on each instance, the total is the instance's.
// A person holds at most 5 streams in one workspace and 10 across all of them.
export const PAGE = 500;
// More than one page of the reader, so a burst that fills a whole page reaches a stream that keeps up.
const QUEUE_LIMIT = 512;
const PER_USER_PER_WORKSPACE = 5;
const PER_USER = 10;
const PER_PROCESS = 1000;
const SAFETY_READ_MS = 5_000;
// A person sees a change at most this much later, and a burst is read in pages and not event by event.
const GATHER_MS = 250;
const TICK_MS = 15_000;
const WRITE_TIMEOUT_MS = 10_000;
const LAG_LOG_MS = 60_000;
const RETRY_AFTER_SECONDS = 30;
// The reader stops asking for a page after this many failures in a row at one cursor, and only once they have gone on
// for a while: a busy server looks often enough to fail three times within a second.
const FAILURES_BEFORE_SKIP = 3;
const FAILING_BEFORE_SKIP_MS = 30_000;
/** The highest id: a cursor with it has passed every event of its xid. */
export const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";

/** A state change of a target of the workspace: for everyone who may read it. */
interface StateEvent {
  readonly type: "state";
  readonly xid: string;
  readonly id: string;
  readonly postId: string;
  readonly variantId: string;
  readonly state: string;
}

/** A new notification: for the one person it is for, as its id and its kind and nothing else. */
interface NoticeEvent {
  readonly type: "notice";
  readonly xid: string;
  readonly id: string;
  readonly kind: string;
}

export type StreamEvent = StateEvent | NoticeEvent;

export interface Subscription {
  /** Waits until events are queued, the hub cuts this stream off or `ms` has passed, and takes nothing. */
  arrived(ms: number): Promise<"events" | "dropped" | "quiet">;
  /** The events queued since the last call, once there are any or `ms` has passed; `dropped` once the hub cut this stream off. */
  next(ms: number): Promise<{ events: StreamEvent[]; dropped: boolean }>;
  release(): void;
}

export interface HubOptions {
  readonly pool: AppPool;
  /** The database URL the LISTEN connection uses; it is its own connection, not a slot of the pool. */
  readonly listenUrl: string;
  readonly logger: Logger;
  readonly now: () => number;
  readonly safetyReadMs?: number | undefined;
  /** How long wake-ups are gathered after a read. */
  readonly gatherMs?: number | undefined;
  readonly tickMs?: number | undefined;
  readonly lagLogMs?: number | undefined;
  readonly writeTimeoutMs?: number | undefined;
}

export interface EventHub {
  /** How often a stream re-checks its caller, and sends a heartbeat. */
  readonly tickMs: number;
  /** How long a write may wait for a client before the stream is cut off. */
  readonly writeTimeoutMs: number;
  /** `from` is the visibility horizon when the stream opened: nothing committed below it is for this stream. */
  subscribe(workspaceId: string, userId: string, from: bigint): Subscription;
  streams(): number;
  close(): Promise<void>;
}

interface Row {
  xid: string;
  id: string;
  workspace_id: string;
  post_id: string;
  variant_id: string;
  state: string;
  created_at: Date;
  /** Set on the one row that ends an answer and carries no event. */
  horizon: string | null;
}
interface NoticeRow {
  xid: string;
  id: string;
  workspace_id: string;
  user_id: string;
  kind: string;
  created_at: Date;
  /** Set on the one row that ends an answer and carries no event. */
  horizon: string | null;
}
const SINCE = "SELECT * FROM app.calendar_events_since($1::xid8, $2::uuid, $3)";
const NOTICES_SINCE = "SELECT * FROM app.notification_events_since($1::xid8, $2::uuid, $3)";

// The entry of an event in a stream's queue: a state event is one per variant, a notification is its own.
const queueKey = (event: StreamEvent): string =>
  event.type === "state" ? `state:${event.variantId}` : `notice:${event.id}`;

class Stream implements Subscription {
  // One entry per variant: an event carries the state read when it was fed, so a later event of the same variant replaces
  // the earlier one, and the entry moves to the end so the events stay in cursor order.
  private queue = new Map<string, StreamEvent>();
  private waiting: (() => void) | undefined;
  dropped = false;
  constructor(
    readonly workspaceId: string,
    readonly userId: string,
    private readonly onRelease: (stream: Stream) => void,
  ) {}

  push(event: StreamEvent): void {
    if (this.dropped) return;
    this.queue.delete(queueKey(event));
    if (this.queue.size >= QUEUE_LIMIT) {
      this.drop();
      return;
    }
    this.queue.set(queueKey(event), event);
    this.wake();
  }

  /** Ends the stream's place in the hub at once; the stream itself learns of it from its next read. */
  drop(): void {
    this.dropped = true;
    this.queue.clear();
    this.onRelease(this);
    this.wake();
  }

  private wake(): void {
    const resume = this.waiting;
    this.waiting = undefined;
    resume?.();
  }

  async arrived(ms: number): Promise<"events" | "dropped" | "quiet"> {
    if (this.queue.size === 0 && !this.dropped) {
      await new Promise<void>((resume) => {
        const timer = setTimeout(resume, ms);
        this.waiting = () => {
          clearTimeout(timer);
          resume();
        };
      });
    }
    if (this.dropped) return "dropped";
    return this.queue.size > 0 ? "events" : "quiet";
  }

  async next(ms: number): Promise<{ events: StreamEvent[]; dropped: boolean }> {
    await this.arrived(ms);
    const events = [...this.queue.values()];
    this.queue.clear();
    return { events, dropped: this.dropped };
  }

  release(): void {
    this.drop();
  }
}

function registry() {
  const byWorkspace = new Map<string, Set<Stream>>();
  const perPerson = new Map<string, number>();
  const perUser = new Map<string, number>();
  let total = 0;
  const key = (workspaceId: string, userId: string) => `${workspaceId}/${userId}`;
  const release = (counts: Map<string, number>, at: string) => {
    const left = (counts.get(at) ?? 1) - 1;
    if (left <= 0) counts.delete(at);
    else counts.set(at, left);
  };
  return {
    open(workspaceId: string, userId: string): Stream {
      if (
        total >= PER_PROCESS ||
        (perPerson.get(key(workspaceId, userId)) ?? 0) >= PER_USER_PER_WORKSPACE ||
        (perUser.get(userId) ?? 0) >= PER_USER
      ) {
        throw new Refusal("too_many_requests", "too many open streams", {
          retryAfterSeconds: RETRY_AFTER_SECONDS,
        });
      }
      const stream = new Stream(workspaceId, userId, (done) => this.close(done));
      byWorkspace.set(workspaceId, (byWorkspace.get(workspaceId) ?? new Set()).add(stream));
      perPerson.set(key(workspaceId, userId), (perPerson.get(key(workspaceId, userId)) ?? 0) + 1);
      perUser.set(userId, (perUser.get(userId) ?? 0) + 1);
      total += 1;
      return stream;
    },
    close(stream: Stream): void {
      const set = byWorkspace.get(stream.workspaceId);
      if (!set?.delete(stream)) return;
      if (set.size === 0) byWorkspace.delete(stream.workspaceId);
      release(perPerson, key(stream.workspaceId, stream.userId));
      release(perUser, stream.userId);
      total -= 1;
    },
    of: (workspaceId: string): ReadonlySet<Stream> => byWorkspace.get(workspaceId) ?? new Set(),
    all: (): Stream[] => [...byWorkspace.values()].flatMap((set) => [...set]),
    count: (): number => total,
  };
}

const eventOf = (row: Row): StateEvent => ({
  type: "state",
  xid: row.xid,
  id: row.id,
  postId: row.post_id,
  variantId: row.variant_id,
  state: row.state,
});

const noticeOf = (row: NoticeRow): NoticeEvent => ({
  type: "notice",
  xid: row.xid,
  id: row.id,
  kind: row.kind,
});

/** A page of events and the visibility horizon it was read at: a page that comes back short has seen everything below it. */
async function readPage<R extends { horizon: string | null }>(
  pool: AppPool,
  sql: string,
  cursor: { xid: string; id: string },
): Promise<{ events: R[]; horizon: bigint }> {
  const rows = await withSystem(
    pool,
    "calendar_events",
    async (tx) => (await tx.query<R>(sql, [cursor.xid, cursor.id, PAGE])).rows,
  );
  const marker = rows.find((row) => row.horizon !== null);
  return { events: rows.filter((row) => row.horizon === null), horizon: BigInt(marker?.horizon ?? "0") };
}

/** The visibility horizon: every transaction below it has ended, so a row below it can no longer appear late. */
async function visibilityHorizon(pool: AppPool): Promise<bigint> {
  const found = await pool.query<{ h: string }>("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS h");
  return BigInt(found.rows[0]?.h ?? "1");
}

// Reads every page after a cursor, hands each row on and moves the cursor. No row at or above `below` is handed on, so the
// two sources of one read stop at the same horizon: while both can be read, a client that keeps the id of the last event
// it saw skips nothing. While one keeps failing the other goes on with later ids, and a client that reconnects from one
// of them can miss what the failing one had; the streams open when it is passed over are told to fetch again.
async function follow<R extends { xid: string; id: string; horizon: string | null }>(source: {
  readonly pool: AppPool;
  readonly sql: string;
  readonly at: { xid: string; id: string };
  readonly below: bigint;
  readonly hand: (row: R) => void;
  readonly stopped: () => boolean;
}): Promise<void> {
  const { at, below } = source;
  let full: boolean;
  do {
    const { events, horizon } = await readPage<R>(source.pool, source.sql, at);
    const visible = events.filter((row) => BigInt(row.xid) < below);
    for (const row of visible) source.hand(row);
    const capped = visible.length < events.length;
    full = events.length === PAGE && !capped;
    const last = visible.at(-1);
    const reach = horizon > 0n && horizon < below ? horizon : below;
    // A short page has seen every row below the horizon, so rows that never match are not read again.
    if (capped || (!full && horizon > 0n)) Object.assign(at, { xid: (reach - 1n).toString(), id: MAX_UUID });
    else if (last) Object.assign(at, { xid: last.xid, id: last.id });
  } while (full && !source.stopped());
}

// A state change goes to every stream of its workspace, a notification only to the streams of the person it is for.
function deliverers(streams: ReturnType<typeof registry>, counted: (createdAt: Date) => void) {
  return {
    deliver(row: Row): void {
      for (const stream of streams.of(row.workspace_id)) stream.push(eventOf(row));
      counted(row.created_at);
    },
    deliverNotice(row: NoticeRow): void {
      for (const stream of streams.of(row.workspace_id))
        if (stream.userId === row.user_id) stream.push(noticeOf(row));
      counted(row.created_at);
    },
  };
}

// One source of events and its own cursor, so that a page of one that cannot be read holds back nothing of the other.
function createSource<R extends { xid: string; id: string; horizon: string | null }>(
  { pool, logger, now }: HubOptions,
  source: { readonly name: string; readonly sql: string; readonly hand: (row: R) => void },
) {
  let at = { xid: "0", id: MAX_UUID };
  const failures = { at: "", times: 0, since: 0 };
  // A new cursor, not the old one moved: a read still running from before a new start then cannot move it.
  const startAt = (horizon: bigint): void => {
    at = { xid: (horizon - 1n).toString(), id: MAX_UUID };
  };

  // True once the same cursor has failed too often and for too long: the source then goes on from the horizon.
  const passedOver = (error: unknown, below: bigint): boolean => {
    const cursor = `${at.xid}/${at.id}`;
    failures.times = failures.at === cursor ? failures.times + 1 : 1;
    failures.at = cursor;
    if (failures.times === 1) failures.since = now();
    const failure = { source: source.name, reason: (error as Error).name };
    logger.error({ event: "event_read_failed", ...failure }, "the event reader failed");
    if (failures.times < FAILURES_BEFORE_SKIP || now() - failures.since < FAILING_BEFORE_SKIP_MS)
      return false;
    failures.times = 0;
    startAt(below);
    logger.error(
      { event: "event_source_skipped", ...failure },
      "events that cannot be read were passed over",
    );
    return true;
  };

  return {
    startAt,
    /** Hands on what is new below the horizon; true when events were passed over unread. */
    async read(below: bigint, stopped: () => boolean): Promise<boolean> {
      try {
        await follow<R>({ pool, sql: source.sql, at, below, hand: source.hand, stopped });
        failures.times = 0;
        return false;
      } catch (error) {
        return passedOver(error, below);
      }
    },
  };
}

// The reader follows the outbox and the notifications, each by its own cursor, and hands each event to the streams that
// may have it: a state change to every stream of its workspace, a notification to the streams of the one person it is for.
function createReader(options: HubOptions, streams: ReturnType<typeof registry>) {
  const { pool, logger, now } = options;
  const lag = { max: 0, count: 0 };
  let draining = false;
  let again = false;
  let stopped = false;
  // With no stream open there is nobody to read for.
  const idle = (): boolean => stopped || streams.count() === 0;

  const { deliver, deliverNotice } = deliverers(streams, (createdAt) => {
    lag.max = Math.max(lag.max, Math.max(0, now() - createdAt.getTime()));
    lag.count += 1;
  });
  const states = createSource<Row>(options, { name: "states", sql: SINCE, hand: deliver });
  const notices = createSource<NoticeRow>(options, {
    name: "notifications",
    sql: NOTICES_SINCE,
    hand: deliverNotice,
  });
  const readAll = async (): Promise<void> => {
    const below = await visibilityHorizon(pool);
    const lost = [await states.read(below, () => stopped), await notices.read(below, () => stopped)];
    // A stream that may have missed an event is told to fetch again.
    if (lost.includes(true)) for (const stream of streams.all()) stream.drop();
  };

  // One read runs at a time; a wake that arrives meanwhile makes it read once more when it ends.
  async function drain(): Promise<void> {
    if (draining) {
      again = true;
      return;
    }
    draining = true;
    try {
      do {
        again = false;
        if (idle()) return;
        await readAll();
      } while (again);
    } catch (error) {
      // The horizon could not be asked, so no source was read: the next notification or safety read tries again.
      logger.error({ event: "event_read_failed", reason: (error as Error).name }, "the event reader failed");
    } finally {
      draining = false;
    }
  }

  return {
    drain,
    idle,
    /** What was committed below the horizon is not for a stream that starts at it. */
    startAt(horizon: bigint): void {
      states.startAt(horizon);
      notices.startAt(horizon);
    },
    logLag: () => logLag(logger, lag, streams.count()),
    stop() {
      stopped = true;
    },
  };
}

// Commit-to-emit lag and the open streams of the last minute: counts and times only, never an id or a payload.
function logLag(logger: Logger, lag: { max: number; count: number }, streams: number): void {
  logger.info(
    { event: "event_stream_lag", lag_ms_max: lag.max, events: lag.count, streams },
    "the live update streams",
  );
  Object.assign(lag, { max: 0, count: 0 });
}

export function createEventHub(options: HubOptions): EventHub {
  const streams = registry();
  const reader = createReader(options, streams);
  const gate = createWakeGate(() => void reader.drain(), options.gatherMs ?? GATHER_MS);
  const wake = () => {
    if (!reader.idle()) gate.wake();
  };
  const timers = [
    setInterval(wake, options.safetyReadMs ?? SAFETY_READ_MS),
    setInterval(() => reader.logLag(), options.lagLogMs ?? LAG_LOG_MS),
  ];
  for (const timer of timers) timer.unref();
  const listener = startListener(options.listenUrl, wake, options.logger);

  let closed = false;
  return {
    tickMs: options.tickMs ?? TICK_MS,
    writeTimeoutMs: options.writeTimeoutMs ?? WRITE_TIMEOUT_MS,
    subscribe(workspaceId, userId, from) {
      if (closed) throw new Refusal("service_unavailable", "the event hub is closed");
      const first = streams.count() === 0;
      const stream = streams.open(workspaceId, userId);
      // The first stream starts the reader where it starts itself, and what was committed since is read at once.
      if (first) {
        reader.startAt(from);
        wake();
      }
      return stream;
    },
    streams: () => streams.count(),
    async close() {
      closed = true;
      reader.stop();
      gate.close();
      for (const timer of timers) clearInterval(timer);
      for (const stream of streams.all()) stream.drop();
      await listener.close();
    },
  };
}
