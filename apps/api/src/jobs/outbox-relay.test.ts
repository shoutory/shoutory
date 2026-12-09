import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../logging/logger.js";
import { intervalLoop } from "./outbox-relay.js";

interface Line {
  readonly level: "info" | "warn" | "error";
  readonly fields: Record<string, unknown>;
  readonly message: string | undefined;
}

function capture(): { logger: Logger; lines: Line[] } {
  const lines: Line[] = [];
  const logger: Logger = {
    info: (fields, message) =>
      lines.push({ level: "info", fields: fields as Record<string, unknown>, message }),
    warn: (fields, message) =>
      lines.push({ level: "warn", fields: fields as Record<string, unknown>, message }),
    error: (fields, message) =>
      lines.push({ level: "error", fields: fields as Record<string, unknown>, message }),
    child: () => logger,
  };
  return { logger, lines };
}

const INTERVAL_MS = 1_000;

describe("intervalLoop run time", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { tookMs: 100, logged: false },
    { tookMs: 250, logged: false },
    { tookMs: 251, logged: true },
    { tookMs: 4_000, logged: true },
  ])("a run of $tookMs ms is logged: $logged", async ({ tookMs, logged }) => {
    const { logger, lines } = capture();
    const loop = intervalLoop(
      "test loop",
      () => new Promise((resolve) => setTimeout(resolve, tookMs)),
      logger,
      INTERVAL_MS,
      INTERVAL_MS,
    );
    loop.start();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + tookMs);
    await loop.stop();
    const slow = lines.filter((line) => line.fields.loop === "test loop");
    expect(slow.map((line) => line.fields.durationMs)).toEqual(logged ? [tookMs] : []);
    expect(slow.every((line) => line.level === "info")).toBe(true);
  });

  it("a run that fails is logged with its error and its duration", async () => {
    const { logger, lines } = capture();
    const loop = intervalLoop(
      "failing loop",
      () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("boom")), 500)),
      logger,
      INTERVAL_MS,
      INTERVAL_MS,
    );
    loop.start();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + 500);
    await loop.stop();
    expect(lines.filter((line) => line.level === "error")).toHaveLength(1);
    expect(lines.find((line) => line.fields.loop === "failing loop")?.fields.durationMs).toBe(500);
  });
});
