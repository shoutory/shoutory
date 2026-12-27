import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../logging/logger.js";
import { AT_ONCE, createOutboxRelay, intervalLoop, type OutboxHandlers } from "./outbox-relay.js";

const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const INTERVAL_MS = 60_000;

function running(answer: () => Promise<unknown>) {
  const tick = vi.fn(answer);
  const loop = intervalLoop("counted", tick, logger, INTERVAL_MS, 1_000, 0);
  loop.start();
  return { tick, loop };
}

function capture() {
  const lines: { level: string; fields: unknown; message: unknown }[] = [];
  const keep = (level: string) => (fields: unknown, message: unknown) =>
    void lines.push({ level, fields, message });
  const captured = {
    info: keep("info"),
    warn: keep("warn"),
    error: keep("error"),
    child: () => captured,
  };
  return { captured, lines };
}

const after = (ms: number, end: () => unknown) => () =>
  new Promise((resolve) => setTimeout(resolve, ms)).then(end);

describe("the line for a slow run of a loop", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each([
    { tookMs: 100, logged: false },
    { tookMs: 250, logged: false },
    { tookMs: 251, logged: true },
    { tookMs: 4_000, logged: true },
  ])("a run of $tookMs ms is logged: $logged", async ({ tookMs, logged }) => {
    const { captured, lines } = capture();
    const tick = after(tookMs, () => undefined);
    const loop = intervalLoop("timed", tick, captured, INTERVAL_MS, INTERVAL_MS, 0);
    loop.start();
    await vi.advanceTimersByTimeAsync(tookMs);
    await loop.stop();
    const line = {
      level: "info",
      fields: { loop: "timed", durationMs: tookMs },
      message: "interval loop run was slow",
    };
    expect(lines).toEqual(logged ? [line] : []);
  });

  it("a run that fails is logged with its duration as well as its error", async () => {
    const { captured, lines } = capture();
    const tick = after(500, () => {
      throw new Error("boom");
    });
    const loop = intervalLoop("failing", tick, captured, INTERVAL_MS, INTERVAL_MS, 0);
    loop.start();
    await vi.advanceTimersByTimeAsync(500);
    await loop.stop();
    expect(lines.map((line) => line.level)).toEqual(["info", "error"]);
    expect(lines[0]?.fields).toEqual({ loop: "failing", durationMs: 500 });
  });

  it("a slow run that asks to run again at once still does", async () => {
    const { captured } = capture();
    const tick = vi.fn(after(300, () => AT_ONCE));
    const loop = intervalLoop("eager", tick, captured, INTERVAL_MS, INTERVAL_MS, 0);
    loop.start();
    await vi.advanceTimersByTimeAsync(310);
    expect(tick).toHaveBeenCalledTimes(2);
    // Stopping waits for the run in flight, which only the clock ends.
    const stopped = loop.stop();
    await vi.advanceTimersByTimeAsync(300);
    await stopped;
  });
});

describe("the wait between two ticks of a loop", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("is none while the tick asks to run again at once, and the interval once it no longer does", async () => {
    let left = 3;
    const { tick, loop } = running(async () => (--left > 0 ? AT_ONCE : undefined));
    await vi.advanceTimersByTimeAsync(10);
    expect(tick).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(4);
    await loop.stop();
  });

  // What the other loops' ticks answer today: nothing, or a count of the rows they took.
  it.each([undefined, 0, 3, true])("is the interval for a tick that answers %s", async (answer) => {
    const { tick, loop } = running(async () => answer);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(tick).toHaveBeenCalledTimes(2);
    await loop.stop();
  });

  it("is the interval after a tick that failed", async () => {
    const { tick, loop } = running(async () => Promise.reject(new Error("no database")));
    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
    expect(tick).toHaveBeenCalledTimes(1);
    await loop.stop();
  });

  it("ends with a stop, however often the tick asks to run again", async () => {
    const { tick, loop } = running(async () => AT_ONCE);
    await vi.advanceTimersByTimeAsync(5);
    await loop.stop();
    const made = tick.mock.calls.length;
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(made);
  });
});

// A database that only holds waiting events: a claim takes the next `lim` of them and every mark is accepted.
function waiting(count: number) {
  const events = Array.from({ length: count }, (_, at) => ({
    id: `event-${at}`,
    created_at: "2026-01-01T00:00:00.000000Z",
    type: "test.event",
    workspace_id: null,
    payload: {},
    attempts: 1,
    dead: false,
  }));
  const claims: number[] = [];
  const query = async (text: string, values: unknown[] = []) => {
    if (!text.includes("app.outbox_claim")) return { rows: [{ ok: true }] };
    const rows = events.splice(0, values[0] as number);
    claims.push(rows.length);
    return { rows };
  };
  const client = { query, on: () => undefined, off: () => undefined, release: () => undefined };
  return { pool: { connect: async () => client } as never, claims };
}

function relaying(count: number, handler: OutboxHandlers[string]) {
  const { pool, claims } = waiting(count);
  const handlers = { "test.event": handler };
  const relay = createOutboxRelay({ pool, handlers, logger, intervalMs: INTERVAL_MS });
  relay.start();
  return { relay, claims };
}

describe("a relay with more waiting than one round takes", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("handles 120 events in one go, with no wait between its rounds", async () => {
    const handler = vi.fn(async () => undefined);
    const { relay, claims } = relaying(120, handler);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + 10);
    expect([handler.mock.calls.length, claims]).toEqual([120, [50, 50, 20]]);
    // The last round was not full, so the next one waits.
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(claims).toEqual([50, 50, 20, 0]);
    await relay.stop();
  });

  it("waits after a full round whose handlers all failed", async () => {
    const { relay, claims } = relaying(120, async () => {
      throw new Error("refused");
    });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + 10);
    expect(claims).toEqual([50]);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(claims).toEqual([50, 50]);
    await relay.stop();
  });

  it("ends between two rounds at a stop", async () => {
    let stopped: Promise<void> | undefined;
    let handled = 0;
    const { relay, claims } = relaying(500, async () => {
      // The last event of the first round: the round ends, and no other is to follow.
      handled += 1;
      if (handled === 50) stopped = relay.stop();
    });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + 10);
    await stopped;
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(claims).toEqual([50]);
  });
});
