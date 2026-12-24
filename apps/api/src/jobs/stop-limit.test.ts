import { SealedSecret } from "@shoutory/core/crypto";
import type { AppPool } from "@shoutory/db/pool";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import type { PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialService } from "../channels/credentials.js";
import { createLogger } from "../logging/logger.js";
import { createLedgerTick } from "./ledger/tick.js";
import { createMailSender } from "./mail-sender.js";
import { createOutboxRelay, type IntervalLoop } from "./outbox-relay.js";
import { createTargetDelivery } from "./target-delivery.js";
import { createWebhookDelivery } from "./webhook-delivery.js";

const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
// A database that never answers, so each loop's first pass is still running when the stop arrives.
const pool = { connect: () => new Promise<never>(() => undefined) } as unknown as AppPool;
const keys = {} as never;

const LOOPS: [string, () => IntervalLoop][] = [
  ["the outbox relay", () => createOutboxRelay({ pool, logger, handlers: {} })],
  [
    "the mail sender",
    () => createMailSender({ pool, logger, keys, pepper: new SealedSecret("stop-limit-pepper") }),
  ],
  [
    "the team chat delivery",
    () => createTargetDelivery({ pool, logger, keys, fetchFor: () => () => Promise.reject(new Error()) }),
  ],
  ["the webhook delivery", () => createWebhookDelivery({ pool, logger, keys, egress: {} as never })],
  [
    "the ledger tick",
    () =>
      createLedgerTick({
        pool,
        logger,
        boss: {} as PgBoss,
        registry: createRegistry([]),
        credentials: {} as CredentialService,
      }),
  ],
];

describe("a loop of the worker waits for its pass up to the one stop limit", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each(LOOPS)("%s gives up at 105 seconds, not before", async (_name, make) => {
    const loop = make();
    loop.start();
    // Past the first interval of every loop, so the pass is in flight.
    await vi.advanceTimersByTimeAsync(30_000);
    let stopped = false;
    void loop.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(104_999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toBe(true);
  });
});
