import type { AppPool } from "@shoutory/db/pool";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../../logging/logger.js";
import { createRequestLog } from "./request-log.js";

const entry = (requestId: string) => ({
  requestId,
  workspaceId: undefined,
  userId: undefined,
  route: "/api/v1/things/{thing_id}",
  method: "GET",
  status: 200,
  durationMs: 3,
});

function setup(query: () => Promise<unknown>) {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger({
    secrets: [],
    stream: { write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>) },
  });
  return { lines, log: createRequestLog({ query } as unknown as AppPool, logger) };
}

describe("the request log writer", () => {
  it("logs a failed write at error level with the request id, and throws nothing", async () => {
    const { lines, log } = setup(() => Promise.reject(new Error("the function is gone")));
    log.record(entry("req-failed"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines.filter((line) => line.level === "error")).toMatchObject([
      { requestId: "req-failed", event: "request_log_failed" },
    ]);
  });

  it("keeps a slot until its write settles, however long that takes", async () => {
    vi.useFakeTimers();
    try {
      const { lines, log } = setup(() => new Promise(() => undefined));
      for (let n = 0; n < 32; n++) log.record(entry(`req-${n}`));
      await vi.advanceTimersByTimeAsync(60_000);
      log.record(entry("req-late"));
      expect(lines).toMatchObject([{ level: "warn", requestId: "req-late", event: "request_log_dropped" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the write past 32 in flight with a warning, and takes writes again once they end", async () => {
    const waiting: (() => void)[] = [];
    const { lines, log } = setup(() => new Promise((resolve) => waiting.push(() => resolve(undefined))));
    for (let n = 0; n < 33; n++) log.record(entry(`req-${n}`));
    expect(waiting).toHaveLength(32);
    expect(lines).toMatchObject([{ level: "warn", requestId: "req-32", event: "request_log_dropped" }]);
    for (const finish of waiting) finish();
    await new Promise((resolve) => setImmediate(resolve));
    log.record(entry("req-after"));
    expect(waiting).toHaveLength(33);
  });
});
