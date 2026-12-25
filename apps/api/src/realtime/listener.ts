import { type AppPool, type AppPoolClient, createAppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";

// One LISTEN connection for the process, outside the shared app pool: it is held for the life of the process, so it would
// otherwise take a slot of the pool for good. A lost connection is made again with a bounded backoff, and the reader's
// safety read covers the gap, so a notification missed meanwhile only delays an event.
export const LISTENER_CONNECTIONS = 1;
const CHANNEL = "shoutory_events";
const FIRST_RETRY_MS = 500;
const LONGEST_RETRY_MS = 30_000;

export interface Listener {
  close(): Promise<void>;
}

interface Held {
  readonly pool: AppPool;
  readonly connection: AppPoolClient;
}

// A pool of one, whose only connection is taken and never given back while the listener lives.
async function open(
  url: string,
  hooks: { onLost: (error?: Error) => void; onWake: () => void },
  logger: Logger,
): Promise<Held> {
  const pool = createAppPool(url, (error) => hooks.onLost(error), LISTENER_CONNECTIONS, "shoutory-api");
  // The pool takes its own error listener off a client as it acquires it, and this code resumes only later: a connection
  // the server ends in between would be an uncaught exception, so the listener is added in the acquiring step itself.
  pool.on("connect", (client) => client.on("error", hooks.onLost));
  let connection: AppPoolClient | undefined;
  try {
    connection = await pool.connect();
    connection.on("notification", hooks.onWake);
    connection.on("end", () => hooks.onLost());
    await connection.query(`LISTEN ${CHANNEL}`);
    return { pool, connection };
  } catch (error) {
    // A pool waits for its checked-out client before it ends, so one that failed is given back first.
    connection?.release(true);
    await endPool(pool, logger);
    throw error;
  }
}

// A pool that fails to end is left to the garbage collector; the failure is logged by name, never the connection detail.
async function endPool(pool: AppPool, logger: Logger): Promise<void> {
  try {
    await pool.end();
  } catch (error) {
    logger.warn(
      { event: "event_listener_end_failed", reason: (error as Error).name },
      "the pool did not end",
    );
  }
}

async function discard(held: Held | undefined, logger: Logger): Promise<void> {
  held?.connection.release(true);
  if (held) await endPool(held.pool, logger);
}

export function startListener(url: string, onWake: () => void, logger: Logger): Listener {
  let closed = false;
  let retryMs = FIRST_RETRY_MS;
  let timer: NodeJS.Timeout | undefined;
  let held: Held | undefined;

  const retry = (): void => {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void connect();
    }, retryMs);
    timer.unref();
    retryMs = Math.min(retryMs * 2, LONGEST_RETRY_MS);
  };

  const lost = (error?: Error): void => {
    if (closed || held === undefined) return;
    const old = held;
    held = undefined;
    logger.warn(
      { event: "event_listener_lost", reason: error?.name ?? "ended" },
      "the event listener lost its connection",
    );
    void discard(old, logger).then(retry);
  };

  async function connect(): Promise<void> {
    if (closed) return;
    try {
      const made = await open(url, { onLost: lost, onWake }, logger);
      // A close that came while the connection was being made found nothing to end, so this one is ended here.
      if (closed) return await discard(made, logger);
      held = made;
      retryMs = FIRST_RETRY_MS;
      // The first read after (re)connecting covers every notification missed while it was down.
      onWake();
    } catch (error) {
      logger.warn(
        { event: "event_listener_failed", reason: (error as Error).name },
        "the event listener could not connect",
      );
      retry();
    }
  }

  void connect();
  return {
    close: async () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      const old = held;
      held = undefined;
      await discard(old, logger);
    },
  };
}
