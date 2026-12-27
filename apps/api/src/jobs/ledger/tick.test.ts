import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../../logging/logger.js";
import { createLedgerTick } from "./tick.js";

const SWEEP_MS = 300;
const REVOKING_MS = 50;
const NOTICES_MS = 20;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// How often a batch was admitted, and what the notices of the next run do instead of their short wait.
type Notices = null | (() => Promise<void>);
const seen = vi.hoisted(() => ({ admissions: 0, notices: null as Notices }));
vi.mock("@shoutory/db/context/system", () => ({
  withSystem: async (_pool: unknown, _role: string, run: (tx: unknown) => Promise<unknown>) => {
    await wait(SWEEP_MS);
    const answer = await run({ query: async () => ({ rows: [{ n: 0 }] }) });
    if (typeof answer === "object" && answer !== null && "admitted" in answer) seen.admissions++;
    return answer;
  },
}));
vi.mock("./revoking.js", () => ({ finishRevoking: () => wait(REVOKING_MS) }));
vi.mock("../notices/notices.js", () => ({ sendDueNotices: () => seen.notices?.() ?? wait(NOTICES_MS) }));
vi.mock("./reconcile.js", () => ({ reconcileStep: async () => undefined }));
vi.mock("./poll.js", () => ({ pollStep: async () => undefined }));

interface Line {
  readonly fields: Record<string, unknown>;
  readonly message: string | undefined;
}

function capture(): { logger: Logger; lines: Line[] } {
  const lines: Line[] = [];
  const keep = (fields: unknown, message: string | undefined) =>
    lines.push({ fields: fields as Record<string, unknown>, message });
  const logger: Logger = { info: keep, warn: keep, error: keep, child: () => logger };
  return { logger, lines };
}

const started = (logger: Logger, intervalMs: number) => {
  const loop = createLedgerTick({
    pool: {} as never,
    boss: { send: async () => null } as never,
    registry: { manifests: [], queueNames: () => ({ publish: "publish" }) } as never,
    logger,
    credentials: {} as never,
    intervalMs,
  });
  loop.start();
  return loop;
};

// A run in flight ends only as the fake clock moves.
const stop = async (loop: { stop(): Promise<void> }) => {
  const stopping = loop.stop();
  await vi.advanceTimersByTimeAsync(5_000);
  await stopping;
};

describe("the notices run on a loop of their own", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    seen.notices = null;
    vi.useRealTimers();
  });

  it("admits again while the notices of one run are still held", async () => {
    let release = (): void => undefined;
    seen.notices = () => new Promise<void>((resolve) => (release = resolve));
    const loop = started(capture().logger, 10_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const before = seen.admissions;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(seen.admissions).toBe(before + 1);
    release();
    await stop(loop);
  });

  it("logs a run that throws by the step's name and runs again at the interval", async () => {
    let runs = 0;
    seen.notices = async () => {
      runs++;
      throw new TypeError("never logged");
    };
    const { logger, lines } = capture();
    const loop = started(logger, 10_000);
    await vi.advanceTimersByTimeAsync(12_000);
    await stop(loop);
    expect(runs).toBe(2);
    expect(lines.filter((line) => line.message === "ledger tick step failed")).toEqual(
      Array(2).fill({ message: "ledger tick step failed", fields: { step: "notices", error: "TypeError" } }),
    );
  });

  it("stop waits for a run of the notices in flight", async () => {
    let release = (): void => undefined;
    seen.notices = () => new Promise<void>((resolve) => (release = resolve));
    const loop = started(capture().logger, 60_000);
    await vi.advanceTimersByTimeAsync(2_000);
    let stopped = false;
    void loop.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stopped).toBe(false);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(true);
  });
});

describe("the ledger's slow-run lines", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    seen.notices = null;
    vi.useRealTimers();
  });

  it("names the step in the line of a slow run of the notices", async () => {
    seen.notices = () => wait(1_500);
    const { logger, lines } = capture();
    const loop = started(logger, 60_000);
    await vi.advanceTimersByTimeAsync(3_000);
    await stop(loop);
    expect(lines.map((line) => line.fields)).toContainEqual({
      loop: "ledger notices",
      durationMs: 1_500,
      steps: { notices: 1_500 },
    });
  });

  it("names how long each step took, and nothing else", async () => {
    const { logger, lines } = capture();
    const loop = createLedgerTick({
      pool: {} as never,
      boss: { send: async () => null } as never,
      registry: { manifests: [], queueNames: () => ({ publish: "publish" }) } as never,
      logger,
      credentials: {} as never,
      intervalMs: 60_000,
    });
    loop.start();
    await vi.advanceTimersByTimeAsync(2_000);
    await loop.stop();
    expect(lines).toEqual([
      {
        message: "interval loop run was slow",
        fields: {
          loop: "ledger tick",
          durationMs: 4 * SWEEP_MS + REVOKING_MS,
          steps: {
            "expired leases": SWEEP_MS,
            "due moves": SWEEP_MS,
            "reconnect holds": SWEEP_MS,
            "revoking credentials": REVOKING_MS,
            admission: SWEEP_MS,
            wake: 0,
          },
        },
      },
    ]);
  });
});
