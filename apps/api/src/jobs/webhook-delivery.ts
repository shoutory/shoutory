import type { WebhookEnvelope } from "@shoutory/core/events/payloads";
import type { KeyProvider } from "@shoutory/core/keys";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";
import { STOP_WAIT_MS } from "../shutdown.js";
import type { WebhookEgress } from "../webhooks/address.js";
import { openEndpoint } from "../webhooks/secret.js";
import { type Attempt, sendWebhook } from "../webhooks/send.js";
import { secretsAt, signatureHeader } from "../webhooks/sign.js";
import { inJob } from "./ledger/held.js";
import { AT_ONCE, intervalLoop, waitUpTo } from "./outbox-relay.js";

export interface WebhookDeliveryOptions {
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  readonly egress: WebhookEgress;
  readonly logger: Logger;
  readonly intervalMs?: number;
  readonly stopTimeoutMs?: number;
  readonly now?: () => number;
}

export interface WebhookDelivery {
  /** Claims what is due, starts the sends and returns how many it claimed; it does not wait for them. */
  tick(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

interface Claimed {
  id: string;
  workspace_id: string;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  version: number;
  sequence: string;
  data: Record<string, unknown>;
  claim: string;
  event_created_at: Date;
  lapsed: boolean;
}

type Outcome =
  | Pick<Attempt, "class" | "status" | "excerpt">
  | { readonly class: "no_result" | "key_unusable"; readonly status?: undefined; readonly excerpt: "" };

const MAX_IN_FLIGHT = 32;
const DEFAULT_INTERVAL_MS = 1_000;

const envelopeOf = (row: Claimed): WebhookEnvelope => ({
  id: row.event_id,
  type: row.event_type,
  version: row.version,
  created_at: row.event_created_at.toISOString(),
  workspace_id: row.workspace_id,
  sequence: Number(row.sequence),
  data: row.data,
});

// The address and the secrets are read now, and the time is signed now: an attempt planned before an edit or a rotation
// goes out as the endpoint stands.
async function send(options: WebhookDeliveryOptions, row: Claimed): Promise<Outcome | undefined> {
  const { pool, keys, egress, now = Date.now } = options;
  const endpoint = await inJob(pool, row.workspace_id, (tx) =>
    openEndpoint(tx, keys, row.workspace_id, row.endpoint_id, now()),
  );
  if (endpoint.state === "none") return undefined;
  if (endpoint.state === "unusable") return { class: "key_unusable", excerpt: "" };
  const body = JSON.stringify(envelopeOf(row));
  const at = now();
  const signature = signatureHeader({
    body,
    timestamp: Math.floor(at / 1000),
    secrets: secretsAt(endpoint, at),
  });
  return sendWebhook(egress.fetch, {
    url: endpoint.url,
    body,
    headers: { "content-type": "application/json", "shoutory-signature": signature },
  });
}

async function attempt(options: WebhookDeliveryOptions, row: Claimed): Promise<void> {
  const { pool, logger, now = Date.now } = options;
  const started = now();
  const outcome: Outcome | undefined = row.lapsed
    ? { class: "no_result", excerpt: "" }
    : await send(options, row);
  if (outcome === undefined) return;
  if (outcome.class !== "delivered")
    logger.warn({ id: row.id, class: outcome.class }, "a webhook attempt failed");
  await withSystem(pool, "ledger", (tx) =>
    tx.query("SELECT app.webhook_delivery_record($1, $2, $3, $4, $5, $6, $7, $8)", [
      row.workspace_id,
      row.id,
      row.claim,
      outcome.class,
      outcome.status ?? null,
      outcome.excerpt,
      row.lapsed ? null : Math.max(0, now() - started),
      new Date(now()),
    ]),
  );
}

export function createWebhookDelivery(options: WebhookDeliveryOptions): WebhookDelivery {
  const { pool, logger, now = Date.now } = options;
  const { intervalMs = DEFAULT_INTERVAL_MS, stopTimeoutMs = STOP_WAIT_MS } = options;
  const running = new Set<Promise<void>>();
  let reserved = 0;

  // A failure leaves the lease to lapse, and the attempt is then recorded as one with no result. Only the kind of the
  // error is logged: its text could hold the address.
  function start(row: Claimed): Promise<void> {
    const sending: Promise<void> = attempt(options, row)
      .catch((error: unknown) =>
        logger.error(
          { id: row.id, error: error instanceof Error ? error.name : "NonError" },
          "a webhook attempt stopped",
        ),
      )
      .finally(() => running.delete(sending));
    running.add(sending);
    return sending;
  }

  async function claim(): Promise<Promise<void>[]> {
    const room = MAX_IN_FLIGHT - running.size - reserved;
    if (room <= 0) return [];
    reserved += room;
    try {
      const claimed = await withSystem(pool, "ledger", (tx) =>
        tx.query<Claimed>("SELECT * FROM app.webhook_delivery_claim($1, $2)", [new Date(now()), room]),
      );
      return claimed.rows.map(start);
    } finally {
      reserved -= room;
    }
  }

  // An endpoint gets its next sends when these have ended, so a backlog does not wait out the interval. A send that
  // hangs holds the others back one interval at most.
  async function draining() {
    const sends = await claim();
    if (sends.length === 0) return undefined;
    await waitUpTo(Promise.all(sends), intervalMs);
    return AT_ONCE;
  }

  const loop = intervalLoop("webhook delivery", draining, logger, intervalMs, stopTimeoutMs);
  return {
    tick: async () => (await claim()).length,
    start: loop.start,
    async stop() {
      // One limit for the claim in hand and the requests it started.
      await waitUpTo(
        loop.stop().then(() => Promise.allSettled([...running])),
        stopTimeoutMs,
      );
    },
  };
}
