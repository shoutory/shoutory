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
import { STOP_WAIT_MS } from "../../shutdown.js";
import { sendDueNotices } from "../notices/notices.js";
import { AT_ONCE, type IntervalLoop, intervalLoop } from "../outbox-relay.js";
import { refuseEgress } from "./held.js";
import { pollStep } from "./poll.js";
import { reconcileStep } from "./reconcile.js";
import { finishRevoking } from "./revoking.js";
import { wake } from "./wake.js";

const TICK_MS = 30_000;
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

export async function admitAndWake(
  tx: TenantTx,
  boss: Pick<PgBoss, "send">,
  registry: Registry,
): Promise<{ admitted: readonly Admitted[]; refused: readonly Refused[]; sentBack: number }> {
  if (registry.manifests.length === 0) return { admitted: [], refused: [], sentBack: 0 };
  const { rows: all } = await tx.query<AdmissionRow>("SELECT * FROM app.admit_due_targets($1, $2::jsonb)", [
    ADMIT_BATCH,
    JSON.stringify(providersArgument(registry.manifests)),
  ]);
  // A post sent back for approval left the line with no operation: nothing to wake, and its event tells the author.
  const left = all.filter((row) => row.state !== "needs_approval");
  const rows = left.filter((row): row is AdmissionRow & Admitted => row.state !== "refused");
  const refused = left
    .filter((row) => row.state === "refused")
    .map((row) => ({ variant_id: row.variant_id, reason: String(row.reason) }));
  await wake(tx, boss, rows);
  return { admitted: rows, refused, sentBack: all.length - left.length };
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
  /** Admission alone, for a wake-up deferred to a moment between two ticks. */
  admit(): Promise<void>;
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
        ...(typeof code === "string" ? { errorCode: code } : {}),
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

async function admission(
  { pool, boss, registry, logger }: Pick<LedgerTickOptions, "pool" | "boss" | "registry" | "logger">,
  closing: AbortSignal,
): Promise<boolean> {
  // A short batch does not show the end: a post another session holds is passed over. A call that takes nothing does.
  let took = true;
  for (let batch = 0; batch < MAX_ADMIT_BATCHES && took && !closing.aborted; batch++) {
    const answer = await withSystem(pool, "ledger", (tx) => admitAndWake(tx, boss, registry));
    const { admitted, refused, sentBack } = answer;
    // Ids and the reason only: a refused target is marked, so it is named here once for each marker period.
    for (const row of refused)
      logger.warn({ variant: row.variant_id, reason: row.reason }, "scheduled post refused by admission");
    took = admitted.length + refused.length + sentBack > 0;
  }
  return took;
}

interface SweepAnswer {
  readonly moved: number;
  /** `from` and `to` are named where the ledger refused an ending over an unproven send. */
  readonly refused: readonly {
    readonly id: string;
    readonly reason: string;
    readonly from?: string;
    readonly to?: string;
  }[];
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
      logger.warn(
        { operation: row.id, reason: row.reason, from: row.from, to: row.to },
        "ledger row refused by a sweep",
      );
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
  const admitBacklog = () => admission({ pool, boss, registry, logger }, closing.signal);
  const ticking = timedSteps(failing);
  const { step } = ticking;
  // Answers whether posts may still wait; an admission that failed answers no, so a broken database is not asked in a
  // hot loop.
  async function tick(): Promise<boolean> {
    let waiting = false;
    ticking.restart();
    // One reading of the clock for the whole tick: both sweeps see the same live list.
    const sweeps = sweepsAt(registry, clock());
    await step("expired leases", sweep("SELECT app.sweep_leases($1::jsonb) AS n", sweeps.leases));
    await step("due moves", sweep("SELECT app.sweep_due_moves($1::jsonb) AS n", sweeps.due));
    await step("reconnect holds", sweep("SELECT app.sweep_reconnects() AS n"));
    const providers = channelProvidersOf(registry, adapters);
    await step("revoking credentials", () =>
      finishRevoking({ pool, credentials, providers, logger, closing: closing.signal }),
    );
    await step("admission", async () => {
      waiting = await admitBacklog();
    });
    // A post is admitted before it is due, so the wake-up of admission can come early: waking the queues here in
    // every tick sends it when it falls due, and covers a wake-up that was lost.
    await step("wake", wake);
    return waiting;
  }
  // Read-backs and media polls run on a loop of their own: a provider that answers slowly never delays admission or
  // the sweeps.
  async function reconcile(): Promise<void> {
    const shared = { pool, logger, registry, adapters, fetchFor, resolveTxt, credentials, owner, clock };
    await failing("reconcile", () => reconcileStep({ ...shared, closing: closing.signal }));
    await failing("media poll", () =>
      pollStep({ ...shared, boss, closing: closing.signal, ...(storage === undefined ? {} : { storage }) }),
    );
    // A resend must reach the publish queue at once.
    await wake();
  }
  // While posts wait the next tick follows at once; the sweeps still run between the batches.
  const admitting = async () => ((await tick()) ? AT_ONCE : undefined);
  const loops = [
    // The first tick runs at once: a post that fell due while the worker was down is admitted at the start, not one
    // interval later. Later ticks follow the interval, and one loop never runs two ticks together.
    intervalLoop("ledger tick", admitting, logger, intervalMs, STOP_WAIT_MS, 0, ticking.details),
    intervalLoop("ledger reconcile", reconcile, logger, intervalMs, STOP_WAIT_MS),
    noticesLoop(pool, logger, failing, intervalMs),
  ];
  const admit = () => failing("admission", admitBacklog);
  return { tick: async () => void (await tick()), reconcile, admit, ...together(loops, closing) };
}

// Telling people runs on a loop of its own: it never holds back the next admission.
function noticesLoop(pool: AppPool, logger: Logger, failing: Step, intervalMs: number): IntervalLoop {
  const telling = timedSteps(failing);
  const run = async () => {
    telling.restart();
    await telling.step("notices", () => sendDueNotices({ pool, logger }));
  };
  return intervalLoop("ledger notices", run, logger, intervalMs, STOP_WAIT_MS, 0, telling.details);
}

// The steps of one loop, and how long each took in its latest run, for the line that names a slow run.
function timedSteps(failing: Step) {
  let durations: Record<string, number> = {};
  const step: Step = async (name, run) => {
    const startedAt = performance.now();
    try {
      await failing(name, run);
    } finally {
      durations[name] = Math.round(performance.now() - startedAt);
    }
  };
  const restart = () => {
    durations = {};
  };
  return { step, restart, details: () => ({ steps: durations }) };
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
