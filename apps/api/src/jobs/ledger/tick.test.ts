import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../../logging/logger.js";
import { createLedgerTick } from "./tick.js";

const SWEEP_MS = 300;
const REVOKING_MS = 50;
const NOTICES_MS = 20;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

vi.mock("@shoutory/db/context/system", () => ({
  withSystem: async (_pool: unknown, _role: string, run: (tx: unknown) => Promise<unknown>) => {
    await wait(SWEEP_MS);
    return run({ query: async () => ({ rows: [{ n: 0 }] }) });
  },
}));
vi.mock("./revoking.js", () => ({ finishRevoking: () => wait(REVOKING_MS) }));
vi.mock("../notices/notices.js", () => ({ sendDueNotices: () => wait(NOTICES_MS) }));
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

describe("the ledger tick's slow-run line", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("names how long each step took", async () => {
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
    const slow = lines.find((line) => line.fields.loop === "ledger tick");
    expect(slow?.message).toBe("interval loop run was slow");
    expect(slow?.fields.steps).toEqual({
      "expired leases": SWEEP_MS,
      "due moves": SWEEP_MS,
      "reconnect holds": SWEEP_MS,
      "revoking credentials": REVOKING_MS,
      notices: NOTICES_MS,
      admission: SWEEP_MS,
      wake: 0,
    });
  });
});
