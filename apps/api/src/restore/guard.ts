import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import { scanLedger } from "../jobs/restore-replay.js";
import type { Logger } from "../logging/logger.js";
import type { AppEnv } from "../routes/define-route.js";
import { isRestoredCopy, RESTORED_COPY } from "./mark.js";

// The probes of the load balancer and the orchestrator still answer while the instance replays, and so does the status
// address, which is how an operator reads that it does.
const EXEMPT = new Set(["/healthz", "/readyz", "/statusz"]);
const CHECK_MS = 10_000;
// How long a request waits for the storage: a moment while it has been answering, longer before the first verdict.
const WAIT_MS = 1_000;
const FIRST_WAIT_MS = 5_000;

const REFUSALS = {
  restored: `${RESTORED_COPY}: run \`shoutory restore\``,
  replaying: "the instance is replaying its erasure ledger after a restore: run `shoutory restore`",
  unreadable: "the ledger storage cannot be read",
};

type Verdict = "clear" | "replaying" | "restored";
export type RestoreState = Verdict | "unreadable";

export const restoreRefusal = (state: keyof typeof REFUSALS) =>
  new Refusal("service_unavailable", REFUSALS[state], { details: { reason: "restore" } });

// What tells this database from a copy of it, all read without the storage: a restored volume, a promoted replica and
// another host start their server at another time, and a dump put back gives the database or the table a new oid.
const IDENTITY = `SELECT s.mark, s.holding, pg_postmaster_start_time()::text AS started,
    (SELECT oid FROM pg_database WHERE datname = current_database()) AS database,
    'app.restore_state'::regclass::oid AS "table"
  FROM app.restore_state_read() AS s`;
const identityRow = z.object({
  mark: z.coerce.bigint(),
  holding: z.boolean(),
  started: z.string(),
  database: z.coerce.number(),
  table: z.coerce.number(),
});
type Identity = z.output<typeof identityRow>;

const isAnother = (now: Identity, before: Identity) =>
  now.started !== before.started ||
  now.database !== before.database ||
  now.table !== before.table ||
  now.mark < before.mark;

interface Look {
  readonly since: number;
  readonly done: Promise<void>;
}

async function within(done: Promise<void>, ms: number): Promise<void> {
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface Deps {
  readonly pool: AppPool;
  readonly ledger: StorageDriver;
  readonly checkMs?: number;
  readonly logger?: Logger | undefined;
  readonly now?: () => number;
}

/**
 * Whether the database is behind the ledger storage: an older copy, a restore that has not finished, or an erasure
 * ledger entry the database lacks. The database says who it is every few seconds; the storage is looked at beside
 * that, one look at a time and on a clock of its own, which asking the database never moves. A clear verdict outlives a storage that stops answering for as long as the database stays
 * the one it was about. Without one, a storage that cannot be read refuses, since an erasure could be waiting in it.
 */
export class RestoreCheck {
  #known: Identity | undefined;
  #verdict: Verdict | undefined;
  // The last ledger key every entry up to which the database has.
  #cursor: string | undefined;
  // Moves when the verdict is dropped, so a look that began before never brings it back.
  #epoch = 0;
  #identifiedAt = Number.NEGATIVE_INFINITY;
  #identifying: Promise<void> | undefined;
  #lookedAt = Number.NEGATIVE_INFINITY;
  #look: Look | undefined;
  #inTime = true;
  #failed = false;
  readonly #now: () => number;

  constructor(private readonly deps: Deps) {
    this.#now = deps.now ?? (() => Date.now());
  }

  #isDue(at: number): boolean {
    return this.#now() - at >= (this.deps.checkMs ?? CHECK_MS);
  }

  // The next request asks the database who it is and looks at the storage again.
  #checkAgain(): void {
    this.#identifiedAt = Number.NEGATIVE_INFINITY;
    this.#lookedAt = Number.NEGATIVE_INFINITY;
  }

  /**
   * What a request is answered by. A probe asks the database who it is every time, and looks at the storage again
   * until the verdict is clear, so a restore that begins or ends shows at once.
   */
  async current({ probe = false } = {}): Promise<RestoreState> {
    if (probe || this.#isDue(this.#identifiedAt)) await this.#identifyOnce();
    // Read after the database has answered: another database than before makes a look due.
    const due = this.#isDue(this.#lookedAt) || (probe && this.#verdict !== "clear");
    const look = due ? this.#startLook() : this.#look;
    if (look) {
      const clear = this.#verdict === "clear";
      const bound = clear ? (this.#inTime ? WAIT_MS : 0) : FIRST_WAIT_MS;
      await within(look.done, look.since + bound - this.#now());
    }
    return this.#verdict ?? "unreadable";
  }

  /** Looks at the storage now, and says so when it cannot be read. */
  async live(): Promise<RestoreState> {
    await this.#identifyOnce();
    const look = this.#startLook();
    await within(look.done, look.since + FIRST_WAIT_MS - this.#now());
    if (this.#look === look || this.#failed) return "unreadable";
    return this.#verdict ?? "unreadable";
  }

  #forget(verdict: Verdict | undefined): void {
    this.#epoch += 1;
    this.#verdict = verdict;
    this.#cursor = undefined;
  }

  async #identify(): Promise<void> {
    const { rows } = await this.deps.pool.query(IDENTITY);
    const now = identityRow.parse(rows[0]);
    if (this.#known && isAnother(now, this.#known)) {
      this.#forget(undefined);
      this.#checkAgain();
    }
    if (now.holding) this.#forget("restored");
    this.#known = now;
    this.#identifiedAt = this.#now();
  }

  #identifyOnce(): Promise<void> {
    this.#identifying ??= this.#identify().finally(() => {
      this.#identifying = undefined;
    });
    return this.#identifying;
  }

  async #read(): Promise<{ verdict: Verdict; cursor: string | undefined }> {
    // An older copy may lack entries the last look found known, so it starts over.
    if (await isRestoredCopy(this.deps.pool, this.deps.ledger))
      return { verdict: "restored", cursor: undefined };
    const after = this.#cursor;
    const scan = await scanLedger(this.deps, { limit: 1, ...(after === undefined ? {} : { after }) });
    // An object that cannot be read may hold an erasure; `shoutory restore` names it.
    const due = scan.entries.length + scan.unread.length > 0;
    return { verdict: due ? "replaying" : "clear", cursor: scan.lastKey };
  }

  async #run(since: number): Promise<void> {
    const epoch = this.#epoch;
    try {
      const found = await this.#read();
      // The database may have become another one while the storage was being read.
      await this.#identify();
      if (epoch === this.#epoch) {
        this.#verdict = found.verdict;
        this.#cursor = found.cursor;
      } else if (this.#verdict === undefined) this.#checkAgain();
      this.#inTime = this.#now() - since <= WAIT_MS;
      this.#failed = false;
    } catch (error) {
      // Anything else, a database outage above all, is the waiting request's own failure and is looked at again.
      if (!(error instanceof StorageError)) {
        this.#checkAgain();
        throw error;
      }
      this.deps.logger?.error({ err: error }, "the ledger storage could not be read");
      this.#inTime = false;
      this.#failed = true;
    }
  }

  // A look that never ends is not started a second time.
  #startLook(): Look {
    if (this.#look) return this.#look;
    const since = this.#now();
    this.#lookedAt = since;
    const done = this.#run(since).finally(() => {
      this.#look = undefined;
    });
    // Nobody may be waiting any more when it fails; a request that still waits gets the failure.
    done.catch((error: unknown) => this.deps.logger?.error({ err: error }, "the restore check failed"));
    this.#look = { since, done };
    return this.#look;
  }
}

// The pages and their files need no database, so they stay reachable and can say what is wrong. Every other route has
// a path of its own besides the catch-all, the app-wide middleware included.
const onlyTheShell = (matched: ReturnType<typeof matchedRoutes>) =>
  matched.some((route) => route.method === "GET" && route.path === "/*") &&
  matched.every((route) => route.path === "/*");

/** Refuses traffic until `shoutory restore` has run, whenever the check says the database may not be used. */
export function restoreGuard(deps: Deps, check = new RestoreCheck(deps)): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (EXEMPT.has(c.req.path) || onlyTheShell(matchedRoutes(c))) return next();
    const state = await check.current();
    if (state !== "clear") throw restoreRefusal(state);
    return next();
  };
}
