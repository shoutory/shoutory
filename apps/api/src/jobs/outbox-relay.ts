import { StorageError } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";
import { STOP_WAIT_MS } from "../shutdown.js";

interface OutboxEvent {
  readonly id: string;
  readonly type: string;
  readonly workspaceId: string | null;
  readonly payload: unknown;
  readonly attempts: number;
  /** When the row was written, as the database prints it. */
  readonly createdAt: string;
}
// The signal aborts when the handler has run too long: it must stop its work then, since the row is no longer its to end.
export type OutboxHandlers = Readonly<
  Record<string, (event: OutboxEvent, signal: AbortSignal) => Promise<void>>
>;

export interface OutboxRelay {
  tick(): Promise<number>;
  // An interval loop, not a queue schedule, so lag stays far under its limit.
  start(): void;
  stop(): Promise<void>;
}

export interface OutboxRelayOptions {
  readonly pool: AppPool;
  readonly handlers: OutboxHandlers;
  readonly logger: Logger;
  readonly batch?: number;
  // Inside the 5-minute lease, unless a heartbeat keeps the claim.
  readonly handlerTimeoutMs?: number;
  readonly heartbeatMs?: number;
  readonly types?: readonly string[];
  readonly excludeTypes?: readonly string[];
  readonly intervalMs?: number;
  readonly stopTimeoutMs?: number;
  /** A clock in ms that only goes forward. */
  readonly now?: () => number;
}

interface Claimed {
  id: string;
  created_at: string;
  type: string;
  workspace_id: string | null;
  payload: unknown;
  attempts: number;
  dead: boolean;
}

const DEFAULT_INTERVAL_MS = 1_000;
const DEFAULT_BATCH = 50;
const DEFAULT_HANDLER_TIMEOUT_MS = 60_000;
// What `app.outbox_claim` leases a row for.
const LEASE_MS = 5 * 60_000;

class HandlerAborted extends Error {
  constructor(override readonly name: "HandlerTimeout" | "ClaimLost" | "RelayStopping") {
    super(`the outbox handler was stopped: ${name}`);
  }
}

// Any abort ends the wait at once: the row is no longer this handler's to end.
function runWithin(
  handler: OutboxHandlers[string],
  event: OutboxEvent,
  ms: number,
  controller: AbortController,
): Promise<void> {
  const timer = setTimeout(() => controller.abort(new HandlerAborted("HandlerTimeout")), ms);
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([handler(event, controller.signal), aborted]).finally(() => {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", onAbort);
  });
}

// Beats run one after another; a beat that fails to reach the database is logged and the next one tries again, since
// only an answer of false means the claim is lost. The returned stop waits for a beat in flight.
function keepClaim(
  { pool, logger, heartbeatMs }: OutboxRelayOptions,
  row: Claimed,
  controller: AbortController,
): () => Promise<void> {
  if (heartbeatMs === undefined) return async () => undefined;
  let live = true;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  const beat = async () => {
    try {
      const kept = await withSystem(pool, "outbox_relay", (tx) =>
        tx.query<{ ok: boolean }>("SELECT app.outbox_heartbeat($1, $2, $3) AS ok", [
          row.id,
          row.created_at,
          row.attempts,
        ]),
      );
      if (live && kept.rows[0]?.ok !== true) controller.abort(new HandlerAborted("ClaimLost"));
    } catch (error) {
      logger.error({ type: row.type, id: row.id, error: errorKind(error) }, "outbox heartbeat failed");
    }
    if (live && !controller.signal.aborted) schedule();
  };
  const schedule = () => {
    timer = setTimeout(() => {
      inFlight = beat();
    }, heartbeatMs);
  };
  schedule();
  return () => {
    live = false;
    clearTimeout(timer);
    return inFlight;
  };
}

const errorKind = (error: unknown) => (error instanceof Error ? error.name : "NonError");
const failure = (error: unknown) => ({
  error: errorKind(error),
  storageCode: error instanceof StorageError ? error.cause : undefined,
});

export async function waitUpTo(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([promise, limit]);
  clearTimeout(timer);
}

/** A tick that answers this is run again with no wait between; any other answer waits the interval. */
export const AT_ONCE = Symbol("at once");

export interface IntervalLoop {
  start(): void;
  stop(): Promise<void>;
}

// Quick runs of the one-second loops are the normal case; only a longer one says something about a stall.
const SLOW_RUN_MS = 250;

/**
 * Runs `run` and logs its name and duration when it took longer than 250 ms, whether it ended or failed. `details`, read
 * after the run, adds the run's own breakdown to that line.
 */
export async function timedRun<T>(
  loop: string,
  logger: Logger,
  run: () => Promise<T>,
  details?: () => Record<string, unknown>,
): Promise<T> {
  const startedAt = performance.now();
  try {
    return await run();
  } finally {
    const durationMs = Math.round(performance.now() - startedAt);
    if (durationMs > SLOW_RUN_MS)
      logger.info({ loop, durationMs, ...details?.() }, "interval loop run was slow");
  }
}

export function intervalLoop(
  name: string,
  tick: () => Promise<unknown>,
  logger: Logger,
  intervalMs: number,
  stopMs: number,
  firstMs = intervalMs,
  details?: () => Record<string, unknown>,
): IntervalLoop {
  let state: "idle" | "running" | "stopped" = "idle";
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  function schedule(delayMs = intervalMs): void {
    timer = setTimeout(() => {
      running = timedRun(name, logger, tick, details)
        .then((answer) => (answer === AT_ONCE ? 0 : intervalMs))
        .catch((error: unknown) => {
          logger.error({ err: error }, `${name} tick failed`);
          return intervalMs;
        })
        .then((nextMs) => {
          if (state === "running") schedule(nextMs);
        });
    }, delayMs);
  }
  return {
    start() {
      if (state !== "idle") throw new Error(`the ${name} starts once`);
      state = "running";
      schedule(firstMs);
    },
    async stop() {
      state = "stopped";
      clearTimeout(timer);
      await waitUpTo(running, stopMs);
    },
  };
}

// The database counts the attempts and ends the row dead at its cap, or at once when `final`; a claimer whose lease
// lapsed changes nothing.
const fail = (options: OutboxRelayOptions, row: Claimed, final: boolean) =>
  withSystem(options.pool, "outbox_relay", (tx) =>
    tx.query<{ ok: boolean }>("SELECT app.outbox_fail($1, $2, $3, $4) AS ok", [
      row.id,
      row.created_at,
      row.attempts,
      final,
    ]),
  );

type DeadTally = Map<string, number>;
const bump = (tally: DeadTally, type: string) => tally.set(type, (tally.get(type) ?? 0) + 1);
// A known condition, so a warning: one line per type with a count, never the payload or an id.
const reportDead = (logger: Logger, tally: DeadTally, message: string) => {
  for (const [type, count] of tally) logger.warn({ type, count }, message);
};

// A failure is logged by type and error class only: an error message may carry the payload.
async function deliver(
  options: OutboxRelayOptions,
  row: Claimed,
  controller: AbortController,
  unhandled: DeadTally,
): Promise<boolean> {
  const { pool, handlers, logger, handlerTimeoutMs = DEFAULT_HANDLER_TIMEOUT_MS } = options;
  const handler = handlers[row.type];
  if (!handler) {
    // No handler will ever appear for this claim, so waiting for the cap would only repeat the log line.
    if ((await fail(options, row, true)).rows[0]?.ok === true) bump(unhandled, row.type);
    return false;
  }
  const stopBeats = keepClaim(options, row, controller);
  try {
    const event = {
      id: row.id,
      type: row.type,
      workspaceId: row.workspace_id,
      payload: row.payload,
      attempts: row.attempts,
      createdAt: row.created_at,
    };
    await runWithin(handler, event, handlerTimeoutMs, controller);
  } catch (error) {
    logger.error({ type: row.type, id: row.id, ...failure(error) }, "outbox handler failed");
    await fail(options, row, false);
    return false;
  } finally {
    await stopBeats();
  }
  const marked = await withSystem(pool, "outbox_relay", (tx) =>
    tx.query<{ ok: boolean }>("SELECT app.outbox_mark($1, $2, $3) AS ok", [
      row.id,
      row.created_at,
      row.attempts,
    ]),
  );
  if (!marked.rows[0]?.ok)
    logger.warn({ type: row.type, id: row.id }, "outbox claim was lost before the mark");
  return marked.rows[0]?.ok === true;
}

// A row claimed and never begun goes back with its try. One that cannot be given back stays leased until it lapses.
async function giveBack({ pool, logger }: OutboxRelayOptions, rows: readonly Claimed[]): Promise<void> {
  for (const row of rows) {
    try {
      await withSystem(pool, "outbox_relay", (tx) =>
        tx.query("SELECT app.outbox_release($1, $2, $3)", [row.id, row.created_at, row.attempts]),
      );
    } catch (error) {
      logger.error(
        { type: row.type, id: row.id, error: errorKind(error) },
        "outbox rows could not be given back",
      );
      return;
    }
  }
}

// Delivery is at least once. The handler runs after the claim transaction ended (no external call inside a
// transaction); the mark names the claim's attempt, so a claimer whose lease lapsed cannot end a row another one holds.
// A failed or timed-out event stays unmarked until its cap, an unhandled one ends dead at once: never a simulated success.
export function createOutboxRelay(options: OutboxRelayOptions): OutboxRelay {
  const {
    pool,
    logger,
    batch = DEFAULT_BATCH,
    types = null,
    excludeTypes = null,
    intervalMs = DEFAULT_INTERVAL_MS,
    stopTimeoutMs = STOP_WAIT_MS,
    handlerTimeoutMs = DEFAULT_HANDLER_TIMEOUT_MS,
    heartbeatMs,
    now = () => performance.now(),
  } = options;
  const running = new Set<AbortController>();
  let stopping = false;
  // A row is begun only while its lease still covers one handler, or one beat where the claim is kept by beats.
  const lastStartMs = LEASE_MS - (heartbeatMs ?? handlerTimeoutMs);

  async function tick(): Promise<number> {
    // Read before the claim, so the lease is never taken to end later than the database ends it.
    const began = now();
    const claimed = await withSystem(pool, "outbox_relay", (tx) =>
      tx.query<Claimed>("SELECT * FROM app.outbox_claim($1, $2, $3)", [batch, types, excludeTypes]),
    );
    let marked = 0;
    const capped: DeadTally = new Map();
    const unhandled: DeadTally = new Map();
    for (const row of claimed.rows.filter((one) => one.dead)) bump(capped, row.type);
    const live = claimed.rows.filter((one) => !one.dead);
    let next = 0;
    try {
      while (!stopping && next < live.length && now() - began < lastStartMs) {
        const row = live[next++] as Claimed;
        const controller = new AbortController();
        running.add(controller);
        try {
          if (await deliver(options, row, controller, unhandled)) marked += 1;
        } finally {
          running.delete(controller);
        }
      }
    } finally {
      await giveBack(options, live.slice(next));
      reportDead(logger, capped, "outbox events ended dead after their last attempt");
      reportDead(logger, unhandled, "outbox events have no handler and ended dead");
    }
    return marked;
  }

  const loop = intervalLoop("outbox relay", tick, logger, intervalMs, stopTimeoutMs);
  return {
    tick,
    start: loop.start,
    // A handler in flight is told to stop, so its work and its beats end before the pool closes.
    async stop() {
      stopping = true;
      for (const controller of running) controller.abort(new HandlerAborted("RelayStopping"));
      await loop.stop();
    },
  };
}
