import { OUTBOX_EVENT_TYPES } from "@shoutory/core/events/catalog";
import { digestPeriod, isNewPeriod } from "@shoutory/core/time/digest-period";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { type Due, digestsDue } from "../jobs/digest.js";

const DAY_MS = 86_400_000;

/** Stops every mail, message and webhook the copy had waiting, and drops the events that would have made more. */
export async function dropUnsent(pool: AppPool): Promise<void> {
  await withSystem(pool, "restore", (tx) =>
    tx.query("SELECT app.restore_drop_unsent($1)", [[...OUTBOX_EVENT_TYPES]]),
  );
}

// The period under way is the one that will have ended a whole period from now.
async function writeAsSent(pool: AppPool, row: Due, now: Date): Promise<void> {
  const ahead = now.getTime() + (row.frequency === "weekly" ? 7 : 1) * DAY_MS;
  const period = digestPeriod(new Date(ahead).toISOString(), {
    frequency: row.frequency,
    localTime: row.local_time,
    zone: row.zone,
  });
  // A schedule with an unknown zone or time makes no digest, so there is none to hold back.
  if (period === null || !isNewPeriod(period, row.last_period_start?.toISOString() ?? null)) return;
  await withSystem(pool, "restore", (tx) =>
    tx.query("SELECT app.restore_digest($1, $2, $3, $4)", [
      row.workspace_id,
      row.member_id,
      period.start,
      period.end,
    ]),
  );
}

async function holdDigests(pool: AppPool, now: Date): Promise<void> {
  // Far enough ahead that every member's next digest counts as due, a weekly one included.
  const dueBy = new Date(now.getTime() + 8 * DAY_MS).toISOString();
  let last: Due | undefined;
  for (;;) {
    const page = await digestsDue(pool, dueBy, last);
    if (page.length === 0) return;
    for (const row of page) await writeAsSent(pool, row, now);
    last = page.at(-1);
  }
}

/** Ends every session and every unused way in, and holds back the digest period under way. */
export async function endWaiting(pool: AppPool, now: Date): Promise<void> {
  await withSystem(pool, "restore", (tx) => tx.query("SELECT app.restore_revoke_access()"));
  await holdDigests(pool, now);
}
