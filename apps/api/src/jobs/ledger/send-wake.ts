import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import type { OutboxHandler } from "../outbox-relay.js";
import { ADMIT_QUEUE } from "../registry.js";
import { wake } from "./wake.js";

const waiting = z.object({ due: z.iso.datetime({ offset: true }) });

// "Publish now" waits for its Undo. Its event names the moment that ends, and a wake-up of admission is deferred to it,
// so the send starts then and not at the next tick. A wake-up that is lost costs no more than that wait: the tick stays.
export function sendWaitingHandler({
  pool,
  boss,
}: {
  readonly pool: AppPool;
  readonly boss: Pick<PgBoss, "send">;
}): OutboxHandler {
  return async (event) => {
    const { due } = waiting.parse(event.payload);
    await withSystem(pool, "ledger", (tx) =>
      wake(tx, boss, [{ queue: ADMIT_QUEUE, wake_at: new Date(due) }]),
    );
  };
}
