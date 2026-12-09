import { randomUUID } from "node:crypto";
import { providersArgument, sweepArguments } from "@shoutory/core/ledger/client";
import type { StorageDriver } from "@shoutory/core/storage";
import type { TenantTx } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { AdapterContext, AdapterMap } from "@shoutory/provider-sdk/adapter";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import type { Registry } from "@shoutory/provider-sdk/registry";
import { pastSunset } from "@shoutory/provider-sdk/snapshot";
import type { PgBoss } from "pg-boss";
import { type CredentialService, channelProvidersOf } from "../../channels/credentials.js";
import type { Logger } from "../../logging/logger.js";
import { sendDueNotices } from "../notices/notices.js";
import { type IntervalLoop, intervalLoop } from "../outbox-relay.js";
import { refuseEgress } from "./held.js";
import { pollStep } from "./poll.js";
import { reconcileStep } from "./reconcile.js";
import { finishRevoking } from "./revoking.js";

const TICK_MS = 30_000;
const STOP_MS = 10_000;
// Targets taken in one call; the database caps a call at 500.
const ADMIT_BATCH = 100;
// One tick takes at most this many batches, so one tick never holds the worker for ever.
const MAX_ADMIT_BATCHES = 5;

export interface Admitted {
  readonly operation_id: string;
  readonly workspace_id: string;
  readonly queue: string;
  readonly state: string;
}

// A target admission could not take: it is marked in the database and skipped for a while.
export interface Refused {
  readonly variant_id: string;
  readonly reason: string;
}

interface AdmissionRow extends Partial<Admitted> {
  readonly variant_id: string;
  readonly reason: string | null;
  readonly wake_at: Date | null;
}

const bossDb = (tx: TenantTx) => ({
  executeSql: (text: string, values?: unknown[]) => tx.query(text, values),
});

// An operation that is claimable now is woken at once. One that becomes claimable later is woken by a job deferred to
// the end of its due second: the database gives the due instant, and the start is absolute so that the length of this
// transaction cannot move it. The key is the due second, so operations due in one second share one job that starts
// after all of them are due, and operations due in different seconds never share one.
async function wakeAdmitted(
  tx: TenantTx,
  boss: Pick<PgBoss, "send">,
  rows: readonly (Admitted & { readonly wake_at: Date | null })[],
): Promise<void> {
  const db = bossDb(tx);
  for (const queue of new Set(rows.filter((row) => row.wake_at === null).map((row) => row.queue)))
    await boss.send(queue, {}, { db, singletonKey: queue, retryLimit: 0 });
  const deferred = new Map<string, { queue: string; second: number }>();
  for (const { queue, wake_at } of rows) {
    if (wake_at === null) continue;
    const second = Math.floor(wake_at.getTime() / 1000);
    deferred.set(`due:${queue}:${second}`, { queue, second });
  }
  // In key order, so two admissions committing together never take the unique index of the keys in opposite orders.
  const inOrder = [...deferred].sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [singletonKey, { queue, second }] of inOrder) {
    const startAfter = new Date((second + 1) * 1000).toISOString();
    await boss.send(queue, {}, { db, singletonKey, startAfter, retryLimit: 0 });
  }
}

// The wake-up is sent inside the transaction of `tx`: a rollback leaves no job, and a commit never leaves an operation
// without its job.
export async function admitAndWake(
  tx: TenantTx,
  boss: Pick<PgBoss, "send">,
  registry: Registry,
): Promise<{ admitted: readonly Admitted[]; refused: readonly Refused[] }> {
  if (registry.manifests.length === 0) return { admitted: [], refused: [] };
  const { rows: all } = await tx.query<AdmissionRow>("SELECT * FROM app.admit_due_targets($1, $2::jsonb)", [
    ADMIT_BATCH,
    JSON.stringify(providersArgument(registry.manifests)),
  ]);
  const rows = all.filter((row): row is AdmissionRow & Admitted => row.state !== "refused");
  const refused = all
    .filter((row) => row.state === "refused")
    .map((row) => ({ variant_id: row.variant_id, reason: String(row.reason) }));
  await wakeAdmitted(tx, boss, rows);
  return { admitted: rows, refused };
}

export interface LedgerTickOptions {
  readonly pool: AppPool;
  readonly boss: PgBoss;
  readonly registry: Registry;
  readonly logger: Logger;
  readonly adapters?: AdapterMap;
  readonly fetchFor?: (manifest: Manifest, instanceHost: string | undefined) => typeof fetch;
  readonly resolveTxt?: AdapterContext["resolveTxt"];
  readonly credentials: CredentialService;
  readonly storage?: StorageDriver;
  readonly clock?: () => Date;
  readonly intervalMs?: number;
}
export interface LedgerTick extends IntervalLoop {
  tick(): Promise<void>;
  reconcile(): Promise<void>;
}

// Worked out at each tick: a provider whose API retires between two ticks leaves the live list at the next one.
const sweepsAt = (registry: Registry, now: Date) =>
  sweepArguments(registry.manifests.map((manifest) => ({ ...manifest, live: !pastSunset(manifest, now) })));

// A step that fails is logged and the others still run.
type Step = (name: string, run: () => Promise<unknown>) => Promise<void>;
const stepper =
  (logger: Logger): Step =>
  async (name, run) => {
    try {
      await run();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const fields = {
        step: name,
        error: error instanceof Error ? error.name : "NonError",
        ...(typeof code === "string" ? { code } : {}),
      };
      logger.error(fields, "ledger tick step failed");
    }
  };

// Each send is its own logged step so that one failing send does not skip the others.
async function wakePublish(
  step: Step,
  boss: PgBoss,
  registry: Registry,
  adapters: AdapterMap,
): Promise<void> {
  for (const manifest of registry.manifests) {
    if (adapters[manifest.id] === undefined) continue;
    const queue = registry.queueNames(manifest.id).publish;
    await step(`wake ${manifest.id}`, () => boss.send(queue, {}, { singletonKey: "wake", retryLimit: 0 }));
  }
}

async function admission(pool: AppPool, boss: PgBoss, registry: Registry, logger: Logger): Promise<void> {
  for (let batch = 0; batch < MAX_ADMIT_BATCHES; batch++) {
    const { admitted, refused } = await withSystem(pool, "ledger", (tx) => admitAndWake(tx, boss, registry));
    // Ids and the reason only: a refused target is marked, so it is named here once for each marker period.
    for (const row of refused)
      logger.warn({ variant: row.variant_id, reason: row.reason }, "scheduled post refused by admission");
    if (admitted.length + refused.length < ADMIT_BATCH) return;
  }
}

interface SweepAnswer {
  readonly moved: number;
  readonly refused: readonly { readonly id: string; readonly reason: string }[];
}

// A sweep that put rows back in play wakes the publish queues at once: a shortcut for latency, since the wake at the
// end of the tick sends them anyway. The sweep of due moves also names the rows whose move the database refused.
const sweeper =
  (pool: AppPool, logger: Logger, wake: () => Promise<void>) =>
  (sql: string, argument?: Record<string, unknown>) =>
  async () => {
    const params = argument === undefined ? [] : [JSON.stringify(argument)];
    const answer = await withSystem(pool, "ledger", async (tx) => {
      const { rows } = await tx.query<{ n: number | SweepAnswer }>(sql, params);
      const n = rows[0]?.n;
      return typeof n === "object" ? n : { moved: Number(n ?? 0), refused: [] };
    });
    for (const row of answer.refused)
      logger.warn({ operation: row.id, reason: row.reason }, "ledger row refused by a sweep");
    if (answer.moved > 0) await wake();
  };

export function createLedgerTick({
  pool,
  boss,
  registry,
  logger,
  adapters = {},
  fetchFor = refuseEgress,
  resolveTxt,
  credentials,
  storage,
  clock = () => new Date(),
  intervalMs = TICK_MS,
}: LedgerTickOptions): LedgerTick {
  const owner = `tick-${randomUUID()}`;
  const closing = new AbortController();
  const failing = stepper(logger);
  const wake = () => wakePublish(failing, boss, registry, adapters);
  const sweep = sweeper(pool, logger, wake);
  const admitBacklog = () => admission(pool, boss, registry, logger);
  // How long each step of the latest tick took, for the line that names a slow tick.
  let durations: Record<string, number> = {};
  const step: Step = async (name, run) => {
    const startedAt = performance.now();
    try {
      await failing(name, run);
    } finally {
      durations[name] = Math.round(performance.now() - startedAt);
    }
  };
  async function tick(): Promise<void> {
    durations = {};
    // One reading of the clock for the whole tick: both sweeps see the same live list.
    const sweeps = sweepsAt(registry, clock());
    await step("expired leases", sweep("SELECT app.sweep_expired_leases($1::jsonb) AS n", sweeps.leases));
    await step("due moves", sweep("SELECT app.sweep_due_moves($1::jsonb) AS n", sweeps.due));
    await step("reconnect holds", sweep("SELECT app.sweep_blocked_moves() AS n"));
    await step("revoking credentials", () =>
      finishRevoking({ pool, credentials, providers: channelProvidersOf(registry, adapters), logger }),
    );
    await step("notices", () => sendDueNotices({ pool, logger }));
    await step("admission", admitBacklog);
    // A post is admitted before it is due, so the wake-up of admission can come early: waking the queues at the end of
    // every tick sends it when it falls due, and covers a wake-up that was lost.
    await step("wake", wake);
  }
  // Read-backs and media polls run on a loop of their own: a provider that answers slowly never delays admission or
  // the sweeps.
  async function reconcile(): Promise<void> {
    const shared = { pool, logger, registry, adapters, fetchFor, resolveTxt, credentials, owner, clock };
    await failing("reconcile", () => reconcileStep({ ...shared, closing: closing.signal }));
    await failing("media poll", () =>
      pollStep({ ...shared, closing: closing.signal, ...(storage === undefined ? {} : { storage }) }),
    );
    // A resend must reach the publish queue at once.
    await wake();
  }
  const loops = [
    // The first tick runs at once: a post that fell due while the worker was down is admitted at the start, not one
    // interval later. Later ticks follow the interval, and one loop never runs two ticks together.
    intervalLoop("ledger tick", tick, logger, intervalMs, STOP_MS, 0, () => ({ steps: durations })),
    intervalLoop("ledger reconcile", reconcile, logger, intervalMs, STOP_MS),
  ];
  return { tick, reconcile, ...together(loops, closing) };
}

function together(loops: readonly IntervalLoop[], closing: AbortController): IntervalLoop {
  return {
    start: () => {
      for (const loop of loops) loop.start();
    },
    // A reconcile in flight hands its row back instead of finishing a call the worker is closing on.
    stop: async () => {
      closing.abort();
      await Promise.all(loops.map((loop) => loop.stop()));
    },
  };
}
