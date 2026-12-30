import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { Logger } from "../logging/logger.js";

export interface AiCallSweepDeps {
  /** The worker role: it settles a call only through the sweeper's definer. */
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly now: () => number;
  readonly closing?: AbortSignal | undefined;
}

// A run settles at most this many; the next one, a minute later, takes up the rest.
const PER_RUN = 500;

const expired = z.object({ call_id: z.uuid(), workspace_id: z.uuid() });

/** Books each open call past its lease at its reserve, one call to a transaction, and tells the operator. */
export async function sweepAiCalls({ pool, logger, now, closing }: AiCallSweepDeps): Promise<number> {
  let settled = 0;
  while (settled < PER_RUN && !closing?.aborted) {
    const found = await withSystem(pool, "ai_call_sweep", (tx) =>
      tx.query("SELECT call_id, workspace_id FROM app.ai_call_expire($1)", [new Date(now())]),
    );
    if (found.rows.length === 0) break;
    const call = expired.parse(found.rows[0]);
    logger.warn(
      { cause: "ai_call_unsettled", change: "raised", callId: call.call_id, workspaceId: call.workspace_id },
      "operator_alert",
    );
    settled += 1;
  }
  return settled;
}
