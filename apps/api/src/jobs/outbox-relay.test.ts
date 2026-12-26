import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../logging/logger.js";
import { AT_ONCE, intervalLoop } from "./outbox-relay.js";

const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const INTERVAL_MS = 60_000;

function running(answer: () => Promise<unknown>) {
  const tick = vi.fn(answer);
  const loop = intervalLoop("counted", tick, logger, INTERVAL_MS, 1_000, 0);
  loop.start();
  return { tick, loop };
}

describe("the line for a slow run of a loop", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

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
