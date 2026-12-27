import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import type { AdapterContext, AdapterMap } from "@shoutory/provider-sdk/adapter";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import type { Registry } from "@shoutory/provider-sdk/registry";
import type { PgBoss } from "pg-boss";
import type { CredentialService } from "../../channels/credentials.js";
import type { Logger } from "../../logging/logger.js";
import { runTurn } from "./turn.js";

// A sender stops after this many turns and the queue gets a new wake-up, so the queue's other jobs are not starved.
// While another sender of the job is in a turn it goes on: no new job starts before this one ends.
const MAX_TURNS_PER_JOB = 10;
// A job takes nothing new after this long, so a queue that is never empty still moves to a fresh job.
const JOB_TAKES_MS = 5 * 60_000;
// A sender with nothing to take looks again this often while another one of the job is in a turn.
const LOOK_AGAIN_MS = 1_000;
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

// What the senders of one job share.
interface Job {
  /** Senders inside a turn: the look counts too, since the answer that wins an operation may be the last to come. */
  inTurn: number;
  readonly takesUntil: number;
  /** Fired when a sender finds the job is over: it then ends for every one, never one sender at a time. */
  readonly over: AbortController;
}

// A queue holds one waiting wake-up at a time, so the provider's declared concurrency lives here: one job runs that
// many loops. The job ends when every loop has ended; a loop that failed fails the job after the others are done, so
// no loop outlives its job.
async function drain(options: PublishSubscription, queue: string, loops: number): Promise<void> {
  const job: Job = { inTurn: 0, takesUntil: performance.now() + JOB_TAKES_MS, over: new AbortController() };
  const ended = await Promise.allSettled(Array.from({ length: loops }, () => loop(options, queue, job)));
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

// True when the sender stops with work that may be left.
async function loop(options: PublishSubscription, queue: string, job: Job): Promise<boolean> {
  let turns = 0;
  while (!job.over.signal.aborted) {
    if (performance.now() >= job.takesUntil) return true;
    const result = await turnOf(options, queue, job);
    if (result.kind === "closed") return false;
    if (result.kind === "failed") await nap(LOOK_AGAIN_MS, job.over.signal);
    else if (result.kind === "idle") await endOrWait(options, job);
    else if (++turns >= MAX_TURNS_PER_JOB && job.inTurn === 0) {
      job.over.abort();
      return true;
    }
  }
  return false;
}

// What a sender that found nothing does: beside a turn in flight it looks again, else the job is over.
async function endOrWait(options: PublishSubscription, job: Job): Promise<void> {
  if (job.inTurn === 0 || options.closing.aborted) job.over.abort();
  else await nap(LOOK_AGAIN_MS, job.over.signal);
}

// A wait that ends early when the signal fires.
function nap(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
    if (signal.aborted) done();
  });
}

// A turn that threw beside one in flight is logged and looked past: no new job starts until that one ends, so a sender
// lost here would stay lost until then. With none in a turn the job fails.
async function turnOf(options: PublishSubscription, queue: string, job: Job) {
  try {
    return await countedTurn(options, queue, job);
  } catch (error) {
    if (job.inTurn === 0) throw error;
    options.logger.error({ err: error, queue }, "a publish turn failed; its sender looks again");
    return { kind: "failed" } as const;
  }
}

async function countedTurn(options: PublishSubscription, queue: string, job: Job) {
  job.inTurn += 1;
  try {
    return await runTurn({ ...options, queue });
  } finally {
    job.inTurn -= 1;
  }
}
