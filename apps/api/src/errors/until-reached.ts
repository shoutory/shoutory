import { setTimeout as pause } from "node:timers/promises";
import type { Logger } from "../logging/logger.js";
import { isUnavailable } from "./refusal.js";

const FIRST_WAIT_MS = 500;
// Short, so a save lands soon after the database is back and before another worker starts again from the old state.
const LONGEST_WAIT_MS = 5_000;

interface Keeping {
  readonly logger: Logger;
  /** Ids only: what names the work whose write is held up. */
  readonly ids: Readonly<Record<string, string>>;
  readonly closing?: AbortSignal | undefined;
  /** Where the caller may not wait for ever. */
  readonly forMs?: number;
}

/**
 * Runs a write of something a provider has already answered until the database takes it. Nothing is held between tries.
 * A closing process, or the end of the time given, throws the last failure.
 */
export async function untilReached<T>(keeping: Keeping, write: () => Promise<T>): Promise<T> {
  const until = Date.now() + (keeping.forMs ?? Number.POSITIVE_INFINITY);
  for (let wait = FIRST_WAIT_MS; ; wait = Math.min(wait * 2, LONGEST_WAIT_MS)) {
    try {
      return await write();
    } catch (error) {
      // Whatever stops the write, these ids are the only trace left of what the provider answered.
      const given = () => {
        keeping.logger.error(keeping.ids, "a provider's answer was not written");
        return error;
      };
      if (!isUnavailable(error) || keeping.closing?.aborted || Date.now() >= until) throw given();
      if (wait === FIRST_WAIT_MS)
        keeping.logger.error(keeping.ids, "the database is away; a provider's answer is written again");
      // The pause rejects only when the process closes, and the caller is told what failed, not that the wait ended.
      await pause(wait, undefined, keeping.closing === undefined ? {} : { signal: keeping.closing }).catch(
        () => {
          throw given();
        },
      );
    }
  }
}
