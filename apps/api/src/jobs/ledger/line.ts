import { lineInterval, lineWait } from "@shoutory/core/ledger/client";
import type { TenantTx } from "@shoutory/db/context";
import { withAdvisoryLock } from "@shoutory/db/locks";
import type { AppPool } from "@shoutory/db/pool";
import type { PgBoss } from "pg-boss";
import { fencedMove, type Held, inJob, type MoveChanges, movedOrLost, type TurnResult } from "./held.js";
import { wake } from "./wake.js";

// A channel's line is its posts that are due and still wait; a held post stands behind those that fell due before it.
async function lastPlaceInSeconds(tx: TenantTx, held: Held): Promise<number | null> {
  const { rows } = await tx.query<{ last: number | null }>(
    `SELECT extract(epoch FROM max(w.next_attempt_at) - clock_timestamp())::float8 AS last
       FROM app.operations w, app.operations o
      WHERE o.workspace_id = $1 AND o.id = $2 AND w.workspace_id = o.workspace_id AND w.channel_id = o.channel_id
        AND w.state = 'pending' AND w.kind = 'publish' AND w.part_index = 0 AND w.due_at <= clock_timestamp()
        AND w.next_attempt_at > clock_timestamp()
        AND (w.due_at, w.id) < (o.due_at, o.id)`,
    [held.claim.workspaceId, held.claim.id],
  );
  return rows[0]?.last ?? null;
}

// The place of a post that fell due after this one and stands a second or less before the place this one would get.
async function placeJustAhead(tx: TenantTx, held: Held, waitSeconds: number): Promise<string | null> {
  const { rows } = await tx.query<{ place: string }>(
    `SELECT w.next_attempt_at::text AS place
       FROM app.operations w, app.operations o
      WHERE o.workspace_id = $1 AND o.id = $2 AND w.workspace_id = o.workspace_id AND w.channel_id = o.channel_id
        AND w.state = 'pending' AND w.kind = 'publish' AND w.part_index = 0 AND w.due_at <= clock_timestamp()
        AND (w.due_at, w.id) > (o.due_at, o.id)
        AND w.next_attempt_at >= clock_timestamp() + make_interval(secs => $3::float8 - 1)
        AND w.next_attempt_at < clock_timestamp() + make_interval(secs => $3::float8)
      ORDER BY w.next_attempt_at LIMIT 1`,
    [held.claim.workspaceId, held.claim.id, waitSeconds],
  );
  return rows[0]?.place ?? null;
}

// Where a post waits for its own place. The channel's lock keeps two workers from giving one second twice.
async function placeOf(tx: TenantTx, held: Held, bucketWaitSeconds: number): Promise<MoveChanges> {
  // At least a second, so a line that emptied meanwhile never makes the row due at once.
  const atLeastASecond = (seconds: number) => Math.max(1, seconds);
  if (!held.operation.lines_up) return { waitSeconds: atLeastASecond(bucketWaitSeconds) };
  return withAdvisoryLock(
    tx,
    "channel",
    async () => {
      const waitSeconds = atLeastASecond(
        lineWait({
          bucketWaitSeconds,
          lastPlaceInSeconds: await lastPlaceInSeconds(tx, held),
          intervalSeconds: lineInterval(held.manifest.rateLimits),
        }),
      );
      // Rounding to whole seconds lands a head a hair behind the post after it, round after round: they share the
      // place instead, and the claim takes the older of the two first.
      const shared = await placeJustAhead(tx, held, waitSeconds);
      return shared === null ? { waitSeconds } : { attemptAt: shared };
    },
    held.operation.channel_id,
  );
}

/** Back to `pending` with a wake-up for its second, in the one transaction; false when the lease is lost. */
export async function putBack(
  tx: TenantTx,
  boss: Pick<PgBoss, "send">,
  held: Held,
  queue: string,
  from: string,
  place: MoveChanges,
): Promise<boolean> {
  const result = await fencedMove(tx, held, from, "pending", place);
  if (result.outcome !== "moved") return false;
  const { rows } = await tx.query<{ next_attempt_at: Date }>(
    "SELECT next_attempt_at FROM app.operations WHERE id = $1",
    [held.claim.id],
  );
  await wake(tx, boss, [{ queue, wake_at: rows[0]?.next_attempt_at ?? null }]);
  return true;
}

// How many waiting posts one held post places; the next one held places the rest.
const LINE_BATCH = 500;

// The posts waiting behind get their places too, so that none is claimed only to learn its own.
async function placeLine(tx: TenantTx, boss: Pick<PgBoss, "send">, held: Held): Promise<void> {
  const { rows } = await tx.query<{ wake_queue: string; wake_at: Date }>(
    "SELECT wake_queue, wake_at FROM app.operation_line_place($1, $2, $3, $4)",
    [held.claim.workspaceId, held.claim.id, lineInterval(held.manifest.rateLimits), LINE_BATCH],
  );
  await wake(
    tx,
    boss,
    rows.map((row) => ({ queue: row.wake_queue, wake_at: row.wake_at })),
  );
}

/**
 * A post our own limit holds back goes back to `pending` for its own second, with a wake-up for it: nothing was asked
 * of the network, so no attempt is counted.
 */
export async function holdBack(
  pool: AppPool,
  boss: Pick<PgBoss, "send">,
  held: Held,
  queue: string,
  bucketWaitSeconds: number,
): Promise<TurnResult> {
  const moved = await inJob(pool, held.claim.workspaceId, async (tx) => {
    const back = await putBack(tx, boss, held, queue, "claimed", await placeOf(tx, held, bucketWaitSeconds));
    if (back && held.operation.lines_up) await placeLine(tx, boss, held);
    return back;
  });
  return movedOrLost(held, "pending", moved);
}
