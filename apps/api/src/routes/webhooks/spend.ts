import { createHash } from "node:crypto";
import type { TenantTx } from "@shoutory/db/context";
import { Refusal } from "../../errors/refusal.js";

const MAX_RETRY_SECONDS = 300;

type Scope = "webhook_test" | "webhook_workspace";

// The bucket key is a digest, so the throttle table holds neither a workspace nor an endpoint id.
async function take(tx: TenantTx, scope: Scope, ...subject: string[]): Promise<void> {
  const key = createHash("sha256")
    .update([scope, ...subject].join("\0"))
    .digest("hex");
  const taken = await tx.query<{ allowed: boolean; retry_after_seconds: number }>(
    "SELECT * FROM app.bucket_take($1, $2, 1)",
    [key, scope],
  );
  const row = taken.rows[0];
  if (row?.allowed !== true) {
    throw new Refusal("too_many_requests", "too many events sent by hand", {
      retryAfterSeconds: Math.min(Math.max(1, row?.retry_after_seconds ?? 1), MAX_RETRY_SECONDS),
    });
  }
}

/** A send a person asks for, a test or a repeat, counts for its endpoint and for its workspace. */
export async function spendSend(tx: TenantTx, workspaceId: string, endpointId: string): Promise<void> {
  await take(tx, "webhook_test", workspaceId, endpointId);
  await take(tx, "webhook_workspace", workspaceId);
}
