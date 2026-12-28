import { randomUUID } from "node:crypto";
import { hostname, totalmem } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { ServerRole } from "@shoutory/core/config";
import type { StorageDriver } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { evaluateCauses } from "../health/status.js";
import type { Logger } from "../logging/logger.js";
import { createContainerSampler } from "./container.js";
import { createRequestMinutes, type Figures, type RequestMinutes } from "./requests.js";
import { readVersion } from "./version.js";

const REPORT_MS = 30_000;
// What a stop leaves for the report under way, the last one and the sign-off together.
const SIGN_OFF_MS = 3_000;
const RETRY_MS = 200;
const STORAGE_READ_MS = 2_000;
const MAX_NAME = 128;

export interface CopyIdentity {
  readonly id: string;
  readonly name: string;
  readonly version: string | null;
}

/** The configured name, or the host's: without control characters and no longer than the database holds. */
export function copyName(configured: string | undefined, host = hostname()): string {
  const clean = (name: string) =>
    Array.from(name.replace(/\p{Cc}/gu, "").trim())
      .slice(0, MAX_NAME)
      .join("");
  return clean(configured ?? "") || clean(host) || "unknown";
}

/** One per process: a new id at every start, so two copies that share a name stay two. */
export const copyIdentity = (configured: string | undefined): CopyIdentity => ({
  id: randomUUID(),
  name: copyName(configured),
  version: readVersion(),
});

export interface CopyReporterOptions extends CopyIdentity {
  readonly pool: AppPool;
  readonly logger: Logger;
  /** The networks' manifests, which the causes this copy works out are read against. */
  readonly manifests: readonly Manifest[];
  readonly intervalMs?: number;
  /** The requests this process answered; a process that serves none still reports its minutes. */
  readonly requests?: RequestMinutes;
}

export interface CopyReporter {
  /** Reports now under this role and every 30 s from then on. A failure of this one report is the caller's. */
  report(role: ServerRole): Promise<void>;
  /** What the next figures are read from; a later call adds to what an earlier one gave. */
  measures(sources: MeasuredSources): void;
  /** No further report on the timer. */
  pause(): void;
  /** The last report and the sign-off, within a few seconds; a copy that never reported stays unheard of. */
  signOff(): Promise<void>;
}

// Each row in a transaction of its own; the answer is the database's clock.
const writeRow = (pool: AppPool, values: unknown[]): Promise<Date> =>
  withSystem(pool, "heartbeat", async (tx) => {
    await tx.query("SET LOCAL statement_timeout = '2s'");
    const said = await tx.query<{ now: Date }>(
      "SELECT app.copy_report($1, $2, $3, $4, $5, $6, $7) AS now",
      values,
    );
    const now = said.rows[0]?.now;
    if (!now) throw new Error("the database answered a report with no time");
    return now;
  });

interface MeasuredSources {
  /** Storage that can say its size: a directory, not a bucket. */
  readonly storage?: Pick<StorageDriver, "check"> | undefined;
  readonly ffmpeg?: string | undefined;
}

type Sources = { -readonly [K in keyof MeasuredSources]: MeasuredSources[K] };

interface Space {
  readonly storage_free: number | null;
  readonly storage_total: number | null;
}

// A bucket has neither figure. A directory that was asked and did not say has no free space beside a total of nothing,
// which no real disk has, so that the reader can tell the two apart.
const NOT_MEASURED: Space = { storage_free: null, storage_total: null };
const UNREAD: Space = { storage_free: null, storage_total: 0 };

// A volume that hangs must not silence its copy: the report goes on without the figure, and no second read starts
// while the first still hangs.
function storageReader(logger: Logger, sources: Sources) {
  let hanging = false;
  return async (): Promise<Space> => {
    if (!sources.storage) return NOT_MEASURED;
    if (hanging) return UNREAD;
    hanging = true;
    const read = sources.storage
      .check()
      .then(({ freeBytes, totalBytes }) =>
        freeBytes === null ? UNREAD : { storage_free: freeBytes, storage_total: totalBytes ?? null },
      )
      .catch((error: unknown) => {
        logger.warn({ err: error }, "the storage did not say its size");
        return UNREAD;
      })
      .finally(() => {
        hanging = false;
      });
    return Promise.race([read, sleep(STORAGE_READ_MS, UNREAD, { ref: false })]);
  };
}

function createMeasure(logger: Logger) {
  const container = createContainerSampler({ logger });
  const sources: Sources = {};
  const space = storageReader(logger, sources);

  return {
    from(given: MeasuredSources) {
      Object.assign(sources, given);
    },
    async figures(): Promise<Figures> {
      const [held, stored] = await Promise.all([container(), space()]);
      return {
        cpu_used: held.cpuUsed,
        cpu_allowed: held.cpuAllowed,
        mem_peak: held.memUsed,
        mem_limit: held.memLimit,
        mem_machine: totalmem(),
        new_kills: held.newKills,
        ...stored,
        ffmpeg: sources.ffmpeg ?? null,
      };
    },
  };
}

// The shared causes are worked out after a report and apart from it, so that they can neither delay nor fail one.
function createEvaluation({ pool, logger, manifests }: CopyReporterOptions) {
  let running = false;
  const stopping = new AbortController();
  return {
    run() {
      if (running || stopping.signal.aborted) return;
      running = true;
      evaluateCauses({ pool, logger, manifests, signal: stopping.signal })
        .catch((error: unknown) => logger.error({ err: error }, "the causes could not be worked out"))
        .finally(() => {
          running = false;
        });
    },
    stop: () => stopping.abort(),
  };
}

// One run at a time, in the order they were asked for.
function oneAtATime<A>(run: (argument: A) => Promise<void>) {
  let queue: Promise<void> = Promise.resolve();
  let running = false;
  return {
    busy: () => running,
    send(argument: A): Promise<void> {
      const next = queue
        .catch(() => undefined)
        .then(() => run(argument))
        .finally(() => {
          running = queue !== next;
        });
      queue = next;
      running = true;
      return next;
    },
  };
}

type Row = (stopped: boolean, minute: Date | null, figures: object | null) => Promise<Date>;

// One report: the copy is heard of, then its minutes go, then on a stop the sign-off.
function createWrite(requests: RequestMinutes, measure: ReturnType<typeof createMeasure>, row: Row) {
  const hearAndMeasure = async () => {
    const sample = await measure.figures();
    try {
      requests.heard(await row(false, null, null));
    } finally {
      // After the database's clock is heard, so the figures' minute is never ahead of it; and also where the database
      // cannot take them now.
      requests.measured(sample);
    }
  };

  const flush = async () => {
    for (const { minute, totals } of requests.unsent()) {
      await row(false, minute, totals);
      requests.sent(minute, totals.total);
    }
  };

  // The minutes go before the sign-off. A stop signs off whatever became of them: a copy that does not is taken for
  // one that vanished.
  return async (stopped: boolean) => {
    await hearAndMeasure();
    const flushed = flush();
    await (stopped ? flushed.finally(() => row(true, null, null)) : flushed);
  };
}

export function createCopyReporter(options: CopyReporterOptions): CopyReporter {
  const { pool, logger, id, name, version, intervalMs = REPORT_MS } = options;
  const requests = options.requests ?? createRequestMinutes();
  const measure = createMeasure(logger);
  let role: ServerRole | undefined;
  let timer: NodeJS.Timeout | undefined;

  const row: Row = (stopped, minute, figures) =>
    writeRow(pool, [id, role, name, version, stopped, minute, figures]);
  const { send, busy } = oneAtATime(createWrite(requests, measure, row));
  const causes = createEvaluation(options);
  const tick = () => {
    if (busy()) return;
    send(false)
      .catch((error: unknown) => logger.error({ err: error }, "this copy's report failed"))
      .finally(causes.run);
  };
  const stopTimer = () => {
    causes.stop();
    clearInterval(timer);
  };

  return {
    async report(as) {
      role = as;
      await send(false);
      timer ??= setInterval(tick, intervalMs);
    },
    measures: measure.from,
    pause: stopTimer,
    async signOff() {
      stopTimer();
      if (role === undefined) return;
      await inTime(() => send(true)).catch((error: unknown) =>
        logger.warn({ err: error }, "this copy's last report did not get through"),
      );
    },
  };
}

// Tries until it succeeds or the time is up; an attempt that hangs is left behind.
async function inTime(attempt: () => Promise<void>): Promise<void> {
  const until = Date.now() + SIGN_OFF_MS;
  const retried = async (): Promise<void> => {
    try {
      await attempt();
    } catch (error) {
      if (Date.now() + RETRY_MS >= until) throw error;
      await sleep(RETRY_MS);
      await retried();
    }
  };
  const expired = new AbortController();
  const deadline = sleep(SIGN_OFF_MS, undefined, { signal: expired.signal }).then(() => {
    throw new Error("no time left");
  });
  try {
    await Promise.race([retried(), deadline]);
  } finally {
    expired.abort();
    deadline.catch(() => undefined);
  }
}
