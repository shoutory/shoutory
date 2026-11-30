import { resolveLocal } from "@shoutory/core/time";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";

// When the zone data of the runtime changes, the due time of every future target that is not admitted moves to what the
// data says now. The wall time, the zone and the stored fold choice are never changed. The new rule string is stored
// only after the last page, so a run that stops early is repeated by the next one, and an apply that finds the target
// changed since it was read changes nothing.

const PAGE_SIZE = 200;

const runtimeRule = (): string =>
  `tz=${process.versions.tz};icu=${process.versions.icu};unicode=${process.versions.unicode}`;

interface Candidate {
  workspace_id: string;
  variant_id: string;
  local_due: string;
  due_tz: string;
  due_disambiguation: "earlier" | "later" | null;
  due_at: Date;
}

type Outcome = "moved" | "same" | "skipped" | "unresolved";

const PAGE = `SELECT workspace_id, variant_id, to_char(local_due, 'YYYY-MM-DD"T"HH24:MI:SS') AS local_due, due_tz,
  due_disambiguation, due_at FROM app.zone_recompute_candidates($1, $2)`;

// The stored choice is tried first; a time that has become a gap refuses it and takes the automatic rule.
function instantOf(row: Candidate): string | null {
  const wanted = row.due_disambiguation;
  const chosen = wanted === null ? undefined : resolveLocal(row.local_due, row.due_tz, { user: wanted });
  const answer = chosen?.ok ? chosen : resolveLocal(row.local_due, row.due_tz, "automatic");
  return answer.ok ? answer.instant : null;
}

export async function recomputeZones(deps: {
  readonly pool: AppPool;
  readonly logger: Logger;
  /** The rule string of the runtime; given only by a check that needs another one. */
  readonly rule?: () => string;
}): Promise<{ ran: boolean; moved: number; skipped: number }> {
  const { pool, logger, rule = runtimeRule } = deps;
  const current = rule();
  const stored = await withSystem(
    pool,
    "maintenance",
    async (tx) =>
      (await tx.query<{ rule: string | null }>("SELECT app.zone_rule_state_read() AS rule")).rows[0]?.rule,
  );
  if (stored === current) return { ran: false, moved: 0, skipped: 0 };
  const counts: Record<Outcome, number> = { moved: 0, same: 0, skipped: 0, unresolved: 0 };
  let after: string | null = null;
  for (;;) {
    const page: Candidate[] = await withSystem(
      pool,
      "maintenance",
      async (tx) => (await tx.query<Candidate>(PAGE, [after, PAGE_SIZE])).rows,
    );
    const last = page.at(-1);
    if (last === undefined) break;
    for (const row of page) counts[await applyOne(pool, row, logger)] += 1;
    after = last.variant_id;
  }
  await withSystem(pool, "maintenance", (tx) => tx.query("SELECT app.zone_rule_state_write($1)", [current]));
  const { moved, skipped } = counts;
  logger.info({ moved, skipped, unresolved: counts.unresolved }, "zone recompute finished");
  return { ran: true, moved, skipped };
}

async function applyOne(pool: AppPool, row: Candidate, logger: Logger): Promise<Outcome> {
  const instant = instantOf(row);
  if (instant === null) {
    logger.warn({ variant: row.variant_id }, "zone recompute could not resolve a scheduled time");
    return "unresolved";
  }
  if (new Date(instant).getTime() === row.due_at.getTime()) return "same";
  const applied = await withSystem(
    pool,
    "maintenance",
    async (tx) =>
      (
        await tx.query<{ applied: boolean }>("SELECT app.zone_recompute_apply($1, $2, $3, $4) AS applied", [
          row.workspace_id,
          row.variant_id,
          row.due_at,
          instant,
        ])
      ).rows[0]?.applied === true,
  );
  return applied ? "moved" : "skipped";
}
