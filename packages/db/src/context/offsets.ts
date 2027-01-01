import type { TenantTx } from "./with-tenant.js";

/** Each zone's offset in seconds at the instants a call may write, keyed by epoch second or "now". */
export type Offsets = Record<string, Record<string, number>>;

/** Hands the transaction the caller's own offsets, which SQL uses to write a local time from an instant. */
export async function nameOffsets(tx: Pick<TenantTx, "query">, offsets: Offsets): Promise<void> {
  await tx.query("SELECT set_config('app.named_offsets', $1, true)", [JSON.stringify(offsets)]);
}
