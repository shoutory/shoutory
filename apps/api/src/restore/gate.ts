import type { StorageDriver } from "@shoutory/core/storage";
import type { AppConnection, AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";
import { isRestoredCopy, RESTORED_COPY, raiseMark, readRestoreState } from "./mark.js";

const WAIT_MS = 5_000;
const RAISE_MS = 60_000;

interface Closable {
  close(): Promise<void>;
}

export interface Gated extends Closable {
  /** Settles when a running worker found its database turned into a restored copy, after it stopped. */
  readonly lost: Promise<void>;
}

interface Deps {
  readonly pool: AppPool;
  readonly ledger: StorageDriver;
  readonly logger: Logger;
  readonly start: () => Promise<Closable>;
}

type Verdict = "current" | "copy" | "unknown";

const COPY = `${RESTORED_COPY}: nothing is sent until \`shoutory restore\` has run`;
const UNKNOWN = "the restore records cannot be read or written: the worker waits until they can";

/**
 * Keeps a worker off a restored copy. It starts the work only when the database is current, writes the next number
 * every minute, and looks at each new database connection: a database that is swapped under a running worker is met
 * by one.
 */
export function createRestoreGate(logger: Logger) {
  let raised: bigint | undefined;
  let onCopy: () => void = () => undefined;

  async function onConnect(client: AppConnection): Promise<void> {
    if (raised === undefined) return;
    const state = await readRestoreState(client);
    if (!state.holding && state.mark >= raised) return;
    onCopy();
    throw new Error("this database is a restored copy: the worker takes no new connection to it");
  }

  async function look({ pool, ledger }: Deps): Promise<Verdict> {
    try {
      if (await isRestoredCopy(pool, ledger)) return "copy";
      const mark = await raiseMark(pool, ledger);
      if (mark === undefined) return "copy";
      raised = mark;
      return "current";
    } catch (error) {
      logger.warn({ err: error }, UNKNOWN);
      return "unknown";
    }
  }

  return {
    onConnect,
    start: (deps: Deps): Promise<Gated> =>
      watch(
        deps,
        () => look(deps),
        (stop) => {
          onCopy = stop;
        },
      ),
  };
}

// The first look is made before this returns, so a start on a current database fails as a start when the work cannot
// be started. On a copy it returns at once and waits, so a stop signal is heard.
async function watch(
  { logger, start }: Deps,
  look: () => Promise<Verdict>,
  onCopy: (stop: () => void) => void,
): Promise<Gated> {
  let work: Closable | undefined;
  let timer: NodeJS.Timeout | undefined;
  let turning: Promise<void> | undefined;
  let closed: Promise<void> | undefined;
  let said: Verdict = "current";
  const lost = Promise.withResolvers<void>();

  const close = (): Promise<void> => {
    closed ??= (async () => {
      clearTimeout(timer);
      await turning;
      await work?.close();
    })();
    return closed;
  };
  const stopOnCopy = (): void => {
    if (closed) return;
    logger.error({}, COPY);
    close().then(lost.resolve, lost.reject);
  };
  onCopy(stopOnCopy);

  async function turn(): Promise<void> {
    const verdict = await look();
    if (work !== undefined) {
      if (verdict === "copy") stopOnCopy();
      return;
    }
    if (verdict === "copy" && said !== "copy") logger.error({}, COPY);
    said = verdict;
    if (verdict === "current" && !closed) work = await start();
  }

  const next = (): void => {
    if (closed) return;
    timer = setTimeout(
      () => {
        turning = turn()
          .catch((error: unknown) => logger.error({ err: error }, "the worker did not start"))
          .finally(next);
      },
      work === undefined ? WAIT_MS : RAISE_MS,
    );
  };

  await turn();
  next();
  return { close, lost: lost.promise };
}
