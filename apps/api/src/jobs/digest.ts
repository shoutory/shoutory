import { digestPeriod, isNewPeriod } from "@shoutory/core/time/digest-period";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";

const BATCH = 200;
const RUN_MS = 10 * 60_000;

export interface Due {
  workspace_id: string;
  member_id: string;
  frequency: "daily" | "weekly";
  local_time: string;
  zone: string;
  last_period_start: Date | null;
  // Read as text, so it goes back to the database exactly, an endless past included.
  next_due: string;
}

interface Deps {
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly closing?: AbortSignal | undefined;
}

async function claimIfDue({ pool, logger }: Deps, row: Due, instant: string): Promise<boolean> {
  const period = digestPeriod(instant, {
    frequency: row.frequency,
    localTime: row.local_time,
    zone: row.zone,
  });
  if (period === null) {
    logger.warn({ member: row.member_id }, "a digest schedule names a zone or a time that is not known");
    return false;
  }
  // A period at or before the member's last one was made already.
  if (!isNewPeriod(period, row.last_period_start?.toISOString() ?? null)) return false;
  const claimed = await withSystem(pool, "ledger", (tx) =>
    tx.query<{ made: boolean }>("SELECT app.digest_claim($1, $2, $3, $4) AS made", [
      row.workspace_id,
      row.member_id,
      period.start,
      period.end,
    ]),
  );
  return claimed.rows[0]?.made === true;
}

/** The members whose digest may be due by `instant`, a page after `last`. */
export const digestsDue = (pool: AppPool, instant: string, last: Due | undefined): Promise<Due[]> =>
  withSystem(pool, "ledger", async (tx) => {
    const found = await tx.query<Due>(
      `SELECT workspace_id, member_id, frequency, local_time, zone, last_period_start, next_due::text AS next_due
       FROM app.digest_due($1, $2, $3, $4)`,
      [instant, BATCH, last?.next_due ?? null, last?.member_id ?? null],
    );
    return found.rows;
  });

// The database names the members whose digest may be due and their schedules, page after page; each period is cut here,
// in the member's zone through the one zone helper, and the claim queues the mail in the same transaction as the run, so
// a run that stops early is finished by the next one and two runs never make one period twice. `now` is the clock, given
// only by a check that needs another one.
export async function runDigests(deps: Deps & { readonly now?: () => Date }): Promise<number> {
  const { pool, logger, now = () => new Date() } = deps;
  const instant = now().toISOString();
  const until = Date.now() + RUN_MS;
  let last: Due | undefined;
  let made = 0;
  while (Date.now() < until && !deps.closing?.aborted) {
    const page = await digestsDue(pool, instant, last);
    if (page.length === 0) break;
    for (const row of page) {
      if (deps.closing?.aborted) break;
      if (await claimIfDue(deps, row, instant)) made += 1;
    }
    last = page.at(-1);
  }
  if (made > 0) logger.info({ made }, "digests queued");
  return made;
}
