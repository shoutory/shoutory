import type { KeyProvider } from "@shoutory/core/keys";
import type { TenantTx } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";
import { appLink, type Change, type EventGroup, messageText } from "../notify/targets/kinds.js";
import { openTarget } from "../notify/targets/secret.js";
import { type Sent, sendToTarget, type TargetFetchFor } from "../notify/targets/send.js";
import { STOP_WAIT_MS } from "../shutdown.js";
import { inJob } from "./ledger/held.js";
import { intervalLoop, waitUpTo } from "./outbox-relay.js";

export interface TargetDeliveryOptions {
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  readonly fetchFor: TargetFetchFor;
  // The link of a message is built from it, and only when it is an https origin.
  readonly publicOrigin?: string | undefined;
  readonly logger: Logger;
  readonly batch?: number;
  readonly intervalMs?: number;
  readonly stopTimeoutMs?: number;
  readonly now?: () => number;
}

export interface TargetDelivery {
  tick(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

interface Claimed {
  id: string;
  workspace_id: string;
  target_id: string;
  event_group: EventGroup;
  /** For a failed or missed send, the operation it is about. */
  subject_id: string;
  attempts: number;
}

const OF_AN_OPERATION: ReadonlySet<EventGroup> = new Set(["post_failed", "post_missed"]);

// Whether the notice is of an edit or a delete, which is worded apart from a send.
async function changeOf(tx: TenantTx, row: Claimed): Promise<Change | undefined> {
  if (!OF_AN_OPERATION.has(row.event_group)) return undefined;
  const found = await tx.query<{ kind: string }>(
    "SELECT kind FROM app.operations WHERE workspace_id = $1 AND id = $2",
    [row.workspace_id, row.subject_id],
  );
  const kind = found.rows[0]?.kind;
  return kind === "edit" || kind === "delete" ? kind : undefined;
}

type Verdict = Sent | { readonly result: "unusable" } | { readonly result: "gone" };

const DEFAULT_BATCH = 50;
const DEFAULT_INTERVAL_MS = 1_000;
// The lease `notification_delivery_claim` gives a row, and the longest one request may take.
const LEASE_MS = 60_000;
const SEND_MS = 10_000;

function outcomeOf(verdict: Verdict): [string, string | null, number | null] {
  if (verdict.result === "sent") return ["sent", null, null];
  if (verdict.result === "rate_limited") return ["rate_limited", null, verdict.retryAfter];
  if (verdict.result === "unusable") return ["failed", "key_unusable", null];
  if (verdict.result === "gone") return ["failed", "target_gone", null];
  return [verdict.retry ? "retry" : "failed", verdict.cause, null];
}

const mark = (options: TargetDeliveryOptions, row: Claimed, verdict: Verdict) =>
  withSystem(options.pool, "ledger", (tx) =>
    tx.query("SELECT app.notification_delivery_mark($1, $2, $3, $4, $5)", [
      row.id,
      row.attempts,
      ...outcomeOf(verdict),
    ]),
  );

interface Running {
  readonly options: TargetDeliveryOptions;
  // One request at a time for a target, and the targets side by side, so a slow one never holds a good one.
  readonly chains: Map<string, Promise<void>>;
  stopped: boolean;
}

// A row is not started when its send could pass the lease, or after a stop: it goes back to waiting and uses no attempt.
async function deliver(run: Running, row: Claimed, claimedAt: number): Promise<void> {
  const { options } = run;
  const { pool, keys, logger, now = Date.now } = options;
  if (run.stopped || now() - claimedAt + SEND_MS > LEASE_MS) {
    await mark(options, row, { result: "rate_limited", retryAfter: 1 });
    return;
  }
  const { opened, change } = await inJob(pool, row.workspace_id, async (tx) => ({
    opened: await openTarget(tx, keys, row.workspace_id, row.target_id),
    change: await changeOf(tx, row),
  }));
  if (opened.state !== "ready") {
    await mark(options, row, { result: opened.state === "none" ? "gone" : "unusable" });
    return;
  }
  const text = messageText(row.event_group, appLink(options.publicOrigin, row.workspace_id), change);
  const sent = await sendToTarget(options.fetchFor(opened.kind), opened.kind, opened.secret, text, {
    logger,
  });
  if (sent.result === "failed") logger.warn({ id: row.id, cause: sent.cause }, "a team chat delivery failed");
  await mark(options, row, sent);
}

function enqueue(run: Running, row: Claimed, claimedAt: number): void {
  const queued = (run.chains.get(row.target_id) ?? Promise.resolve())
    .then(() => deliver(run, row, claimedAt))
    .catch((error: unknown) =>
      run.options.logger.error({ err: error, id: row.id }, "a team chat delivery stopped"),
    )
    .finally(() => {
      if (run.chains.get(row.target_id) === queued) run.chains.delete(row.target_id);
    });
  run.chains.set(row.target_id, queued);
}

export function createTargetDelivery(options: TargetDeliveryOptions): TargetDelivery {
  const { pool, logger, batch = DEFAULT_BATCH, now = Date.now } = options;
  const { intervalMs = DEFAULT_INTERVAL_MS, stopTimeoutMs = STOP_WAIT_MS } = options;
  const run: Running = { options, chains: new Map(), stopped: false };

  async function tick(): Promise<number> {
    const claimed = await withSystem(pool, "ledger", (tx) =>
      tx.query<Claimed>("SELECT * FROM app.notification_delivery_claim($1)", [batch]),
    );
    const claimedAt = now();
    for (const row of claimed.rows) enqueue(run, row, claimedAt);
    return claimed.rows.length;
  }

  const loop = intervalLoop("target delivery", tick, logger, intervalMs, stopTimeoutMs);
  return {
    tick,
    start: loop.start,
    async stop() {
      run.stopped = true;
      // One limit for the claim in hand and the sends it started.
      await waitUpTo(
        loop.stop().then(() => Promise.allSettled([...run.chains.values()])),
        stopTimeoutMs,
      );
    },
  };
}
