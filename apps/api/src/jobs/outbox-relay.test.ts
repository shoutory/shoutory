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
