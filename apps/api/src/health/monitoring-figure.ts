import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";

export interface FigureDeps {
  readonly pool: AppPool;
  readonly logger: Logger;
  /** The database's time, which every age is counted from. */
  readonly now: Date;
}

/** One figure, or a group read together: undefined where the read failed, and the log says which. */
export async function figure<T>(
  deps: FigureDeps,
  name: string,
  read: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    deps.logger.error({ err: error, figure: name }, "a monitoring figure could not be read");
    return undefined;
  }
}

const ageSeconds = (now: Date, at: Date): number =>
  Math.max(0, Math.round((now.getTime() - at.getTime()) / 1000));

/** Every block says as of when it holds and how old that is. */
export const stamp = (now: Date, asOf: Date | undefined) => ({
  as_of: asOf?.toISOString() ?? null,
  age_seconds: asOf ? ageSeconds(now, asOf) : null,
});

/** The stamp of a block read just now: none where nothing in it could be read. */
export const readNow = (now: Date, ...reads: readonly unknown[]) =>
  stamp(now, reads.some((read) => read !== undefined) ? now : undefined);
