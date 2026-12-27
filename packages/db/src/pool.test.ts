import { afterEach, describe, expect, it } from "vitest";
import { type AppPool, createAppPool } from "./pool.js";

// The worker tick runs every 30 seconds (apps/api/src/jobs/ledger/tick.ts keeps that constant private).
const WORKER_TICK_MS = 30_000;

describe("createAppPool", () => {
  let pool: AppPool | undefined;
  afterEach(async () => {
    await pool?.end();
    pool = undefined;
  });

  it("keeps two connections warm and holds idle ones longer than the worker tick", () => {
    pool = createAppPool("postgres://app@localhost:5432/none", () => undefined);
    expect(pool.options.min).toBe(2);
    expect(pool.options.idleTimeoutMillis).toBeGreaterThan(WORKER_TICK_MS);
  });
});
