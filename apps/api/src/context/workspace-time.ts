import type { ReasonCode } from "@shoutory/core/reasons/catalog";
import { nextValidLocal, resolveLocal } from "@shoutory/core/time";
import type { TenantTx } from "@shoutory/db/context";
import { Refusal } from "../errors/refusal.js";

export const refusedTime = (reason: ReasonCode, more: Record<string, string> = {}) =>
  new Refusal("unprocessable_content", `reschedule refused: ${reason}`, { details: { reason, ...more } });

export async function zoneOf(tx: TenantTx, workspaceId: string): Promise<string> {
  const { rows } = await tx.query<{ default_tz: string }>(
    "SELECT default_tz FROM app.workspaces WHERE id = $1",
    [workspaceId],
  );
  return rows[0]?.default_tz ?? "UTC";
}

export async function isPast(tx: TenantTx, instant: string): Promise<boolean> {
  const { rows } = await tx.query<{ past: boolean }>("SELECT $1::timestamptz <= clock_timestamp() AS past", [
    instant,
  ]);
  return rows[0]?.past === true;
}

// A wall time and a zone give the instant; the zone is the one named or else the workspace's, and the database refuses
// an instant that is not ahead. `chosen` is the side of a fold the person picked, kept only when the time is a fold.
export async function workspaceDue(
  tx: TenantTx,
  workspaceId: string,
  localDue: string,
  fold: "earlier" | "later" | undefined,
  named?: string,
  // A caller that maps many times in one request reads the workspace zone once and passes it here.
  workspaceZone?: string,
): Promise<{ local_due: string; due_tz: string; due_at: string; chosen: "earlier" | "later" | null }> {
  const zone = named ?? workspaceZone ?? (await zoneOf(tx, workspaceId));
  const resolved = resolveLocal(localDue, zone, { user: fold ?? null });
  if (!resolved.ok) {
    const next = resolved.code === "local_time_nonexistent" ? nextValidLocal(localDue, zone) : null;
    throw refusedTime(resolved.code, next === null ? {} : { next_valid_local: next });
  }
  const folded = resolved.resolution === "fold_earlier" || resolved.resolution === "fold_later";
  return {
    local_due: localDue,
    due_tz: zone,
    due_at: resolved.instant,
    chosen: folded ? (fold ?? null) : null,
  };
}
