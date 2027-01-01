import { offsetSecondsAt } from "@shoutory/core/time";
import type { TenantTx } from "@shoutory/db/context";
import { nameOffsets, type Offsets } from "@shoutory/db/context/offsets";
import { zoneOf } from "./workspace-time.js";

// SQL writes a local time from an instant. It is handed the app's own offsets for the instants a call may write, so a
// database whose zone data differ from the app's writes the time the app worked out.
const offsetsOf = (zone: string, instants: readonly string[]) =>
  Object.fromEntries(
    instants.map((at) => {
      const moment = new Date(at);
      return [String(Math.floor(moment.getTime() / 1000)), offsetSecondsAt(moment.toISOString(), zone)];
    }),
  );

/** For a job that writes slots of one zone it has already read. */
export const nameZoneOffsets = (tx: TenantTx, zone: string, instants: readonly string[]): Promise<void> =>
  nameOffsets(tx, { [zone]: offsetsOf(zone, instants) });

/** For a call that writes slots of queues: each queue's instants, in the zone the queue keeps. */
export async function nameSlotOffsets(
  tx: TenantTx,
  workspaceId: string,
  slots: ReadonlyMap<string, readonly string[]>,
): Promise<void> {
  if (slots.size === 0) return;
  const { rows } = await tx.query<{ id: string; tz: string }>(
    "SELECT id, tz FROM app.queues WHERE workspace_id = $1 AND id = ANY ($2::uuid[])",
    [workspaceId, [...slots.keys()]],
  );
  const named: Offsets = {};
  for (const queue of rows) {
    named[queue.tz] = { ...named[queue.tz], ...offsetsOf(queue.tz, slots.get(queue.id) ?? []) };
  }
  await nameOffsets(tx, named);
}

/** For a call that sends at an instant it makes itself, whose local time is shown in the workspace's zone. */
export async function nameNowOffset(tx: TenantTx, workspaceId: string, now: Date): Promise<void> {
  const zone = await zoneOf(tx, workspaceId);
  await nameOffsets(tx, { [zone]: { now: offsetSecondsAt(now.toISOString(), zone) } });
}
