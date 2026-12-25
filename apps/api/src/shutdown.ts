import type { Server } from "node:http";

/**
 * How long a stop waits for the work in flight: longer than a provider call that changes something may take, so that
 * no post is left in doubt by a stop.
 */
export const STOP_WAIT_MS = 105_000;

/**
 * When the process gives up: after the pools could close, and before the container runtime kills it, which the compose
 * file sets to 120 seconds, so the process's own exit comes first and says why.
 */
const DRAIN_TIMEOUT_MS = 110_000;

const IDLE_SWEEP_MS = 50;

// A connection a client keeps open after its answer would hold the stop until the keep-alive timeout, so idle ones
// are closed as they fall idle; one with a request still running is left alone.
export function closeServer(server: Server): Promise<void> {
  return new Promise<void>((done, fail) => {
    const sweep = setInterval(() => server.closeIdleConnections(), IDLE_SWEEP_MS);
    server.close((error) => {
      clearInterval(sweep);
      if (error) fail(error);
      else done();
    });
    server.closeIdleConnections();
  });
}

// A pool that ends while a request log write still waits for a connection never serves that write, so the log's
// writes are awaited first.
export async function settleThenEnd(
  settled: () => Promise<void>,
  pools: ReadonlyArray<{ end(): Promise<void> }>,
): Promise<void> {
  await settled();
  await Promise.all(pools.map((pool) => pool.end()));
}

export async function closeTogether(closers: ReadonlyArray<() => Promise<void>>): Promise<void> {
  const results = await Promise.allSettled(closers.map((close) => close()));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** A role that stops in two steps: its work first, then what the work used. */
export interface Stoppable {
  drain(): Promise<void>;
  end(): Promise<void>;
}

// The copy signs off between the two steps of every role: after the last work, while the database pools are open.
// It reports until then: a long drain would otherwise have it taken for a copy that vanished.
export async function stopInOrder(
  roles: readonly Stoppable[],
  copy: { pause(): void; signOff(): Promise<void> },
): Promise<void> {
  try {
    await closeTogether(roles.map((role) => () => role.drain()));
  } finally {
    copy.pause();
    await copy.signOff();
    await closeTogether(roles.map((role) => () => role.end()));
  }
}

export function firstOnly(handler: () => void): () => void {
  let handled = false;
  return () => {
    if (handled) return;
    handled = true;
    handler();
  };
}

export type DrainOutcome = { readonly code: 0 } | { readonly code: 1; readonly reason: "timeout" | "failed" };

export async function drain(
  close: () => Promise<void>,
  { timeoutMs = DRAIN_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<DrainOutcome> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<DrainOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ code: 1, reason: "timeout" }), timeoutMs);
  });
  const closed = close().then(
    (): DrainOutcome => ({ code: 0 }),
    (): DrainOutcome => ({ code: 1, reason: "failed" }),
  );
  try {
    return await Promise.race([closed, expired]);
  } finally {
    clearTimeout(timer);
  }
}
