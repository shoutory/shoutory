import {
  EVERGREEN_LIMITS,
  heldWindowSeconds,
  type PoolPlan,
  type ProviderLimits,
  planPool,
} from "@shoutory/core/evergreen/pick";
import { instantText } from "@shoutory/core/queue";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { nameZoneOffsets } from "../context/named-offsets.js";
import { factsOf, type PoolRow } from "../evergreen/facts.js";
import type { Logger } from "../logging/logger.js";

// Every minute the ten pools checked longest ago get their free slots of the week ahead filled. A pool is read by one
// definer, planned here in core with the duplicate windows and dispatch margins of the providers (which no database
// function can read), and the plan is handed to a definer that writes nothing when the pool changed since it was read
// and stamps the pool as checked either way. A pool whose fill fails never stops the next one.

const PAGE = `SELECT pool_id, workspace_id, version, min_gap_days, tz, paused, slots, held,
  author_rank, items FROM app.evergreen_pools_page($1, $2)`;
const APPLY = "SELECT created FROM app.evergreen_fill_apply($1, $2, $3, $4::jsonb, $5)";

export interface EvergreenDeps {
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly limits: ProviderLimits;
  readonly now: () => Date;
}

async function applyTo(pool: AppPool, row: PoolRow, plan: PoolPlan): Promise<number> {
  const picks = JSON.stringify(
    plan.picks.map((pick) => ({
      slot: pick.slot,
      item_id: pick.itemId,
      last_used_at: pick.lastUsedAt,
      uses: pick.uses,
    })),
  );
  const answer = await withSystem(pool, "maintenance", async (tx) => {
    const slots = plan.picks.map((pick) => pick.slot);
    await nameZoneOffsets(tx, row.tz, slots);
    const made = await tx.query<{ created: number }>(APPLY, [
      row.workspace_id,
      row.pool_id,
      row.version,
      picks,
      plan.status,
    ]);
    return made.rows[0];
  });
  return answer?.created ?? 0;
}

async function fillOne(deps: EvergreenDeps, row: PoolRow): Promise<number> {
  const plan = planPool(factsOf(row), instantText(deps.now()), deps.limits);
  return applyTo(deps.pool, row, plan);
}

export async function fillPools(deps: EvergreenDeps): Promise<{ pools: number; created: number }> {
  const total = { pools: 0, created: 0 };
  const failures: unknown[] = [];
  const pools = await withSystem(
    deps.pool,
    "maintenance",
    async (tx) =>
      (await tx.query<PoolRow>(PAGE, [EVERGREEN_LIMITS.poolsPerTick, heldWindowSeconds(deps.limits)])).rows,
  );
  for (const row of pools) {
    total.pools += 1;
    try {
      total.created += await fillOne(deps, row);
    } catch (error) {
      failures.push(error);
      deps.logger.error({ err: error, pool: row.pool_id }, "evergreen fill failed for a pool");
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "evergreen fill failed for some pools");
  if (total.created > 0) deps.logger.info(total, "evergreen fill finished");
  return total;
}
