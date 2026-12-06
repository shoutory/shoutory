import { digestPeriod, isNewPeriod } from "@shoutory/core/time/digest-period";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";

const BATCH = 200;

interface Due {
  workspace_id: string;
  member_id: string;
  frequency: "daily" | "weekly";
  local_time: string;
  zone: string;
  last_period_start: Date | null;
}

// The database names the members whose digest may be due and their schedules; each period is cut here, in the member's
// zone through the one zone helper, and the claim queues the mail in the same transaction as the run, so a run that stops
// early is finished by the next one and two runs never make one period twice. `now` is the clock, given only by a check
// that needs another one.
export async function runDigests(deps: {
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly now?: () => Date;
}): Promise<number> {
  const { pool, logger, now = () => new Date() } = deps;
  const instant = now().toISOString();
  const due = await withSystem(pool, "ledger", (tx) =>
    tx.query<Due>("SELECT * FROM app.digest_due($1)", [BATCH]),
  );
  let made = 0;
  for (const row of due.rows) {
    const period = digestPeriod(instant, {
      frequency: row.frequency,
      localTime: row.local_time,
      zone: row.zone,
    });
    if (period === null) {
      logger.warn({ member: row.member_id }, "a digest schedule names a zone or a time that is not known");
      continue;
    }
    // A period at or before the member's last one was made already.
    if (!isNewPeriod(period, row.last_period_start?.toISOString() ?? null)) continue;
    const claimed = await withSystem(pool, "ledger", (tx) =>
      tx.query<{ made: boolean }>("SELECT app.digest_claim($1, $2, $3, $4) AS made", [
        row.workspace_id,
        row.member_id,
        period.start,
        period.end,
      ]),
    );
    if (claimed.rows[0]?.made === true) made += 1;
  }
  if (made > 0) logger.info({ made }, "digests queued");
  return made;
}
