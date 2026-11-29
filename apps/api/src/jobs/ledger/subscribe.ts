import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import type { AdapterContext, AdapterMap } from "@shoutory/provider-sdk/adapter";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import type { Registry } from "@shoutory/provider-sdk/registry";
import type { PgBoss } from "pg-boss";
import type { CredentialService } from "../../channels/credentials.js";
import type { Logger } from "../../logging/logger.js";
import { runTurn } from "./turn.js";

// One job drains at most this many turns; a queue that still has work gets a new wake-up, so one job never holds the
// worker for ever and the queue's other jobs are not starved.
const MAX_TURNS_PER_JOB = 10;
// A wake-up waits at most this long for its worker: a post due now is not held back for the queue's default poll.
const POLL_SECONDS = 1;

export interface PublishSubscription {
  readonly pool: AppPool;
  readonly boss: PgBoss;
  readonly registry: Registry;
  readonly logger: Logger;
  readonly adapters: AdapterMap;
  readonly fetchFor: (manifest: Manifest, instanceHost: string | undefined) => typeof fetch;
  readonly resolveTxt?: AdapterContext["resolveTxt"];
  readonly credentials: CredentialService;
  readonly owner: string;
  readonly closing: AbortSignal;
  readonly storage: StorageDriver;
}

// A wake-up carries nothing: the ledger row is the truth.
export async function subscribePublish(options: PublishSubscription): Promise<void> {
  for (const manifest of options.registry.manifests) {
    if (options.adapters[manifest.id] === undefined) continue;
    const queue = options.registry.queueNames(manifest.id).publish;
    await options.boss.work(queue, { localConcurrency: 1, pollingIntervalSeconds: POLL_SECONDS }, () =>
      drain(options, queue, manifest.concurrency),
    );
  }
}

// A queue holds one waiting wake-up at a time, so the provider's declared concurrency lives here: one job runs that
// many loops. The job ends when every loop has ended; a loop that failed fails the job after the others are done, so
// no loop outlives its job.
async function drain(options: PublishSubscription, queue: string, loops: number): Promise<void> {
  const ended = await Promise.allSettled(Array.from({ length: loops }, () => loop(options, queue)));
  const failed = ended.find((one) => one.status === "rejected");
  try {
    if (ended.some((one) => one.status === "fulfilled" && one.value))
      await options.boss.send(queue, {}, { singletonKey: queue, retryLimit: 0 });
  } catch (error) {
    // A loop's failure is the job's error; a refused re-wake must not replace it, and the tick wakes the queue anyway.
    if (failed === undefined) throw error;
    options.logger.error({ err: error, queue }, "the wake-up after a failed publish loop was not sent");
  }
  if (failed !== undefined) throw failed.reason;
}

// True when the turn limit was reached with work left.
async function loop(options: PublishSubscription, queue: string): Promise<boolean> {
  const { pool, logger, registry, adapters, fetchFor, resolveTxt, credentials, owner, closing, storage } =
    options;
  for (let turns = 0; turns < MAX_TURNS_PER_JOB; turns++) {
    const result = await runTurn({
      pool,
      logger,
      registry,
      adapters,
      fetchFor,
      resolveTxt,
      credentials,
      queue,
      owner,
      closing,
      storage,
    });
    if (result.kind === "idle" || result.kind === "closed") return false;
  }
  return true;
}
