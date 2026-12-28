import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";

const WARNED_DAYS = 60;
const DAY_MS = 24 * 60 * 60_000;
const utcDay = (at: Date): number => Math.floor(at.getTime() / DAY_MS);

/**
 * Each network whose API version in use ends within 60 days, with the days left; 0 once it has ended. Only the
 * version's own end date counts: a network that retires is not put right by an update.
 */
export function versionCauses(manifests: readonly Manifest[], now: Date) {
  return manifests.flatMap((manifest) => {
    const end = snapshotOf(manifest, now).sunsetAt;
    if (!end) return [];
    const days = Math.max(0, utcDay(end) - utcDay(now));
    if (days > WARNED_DAYS) return [];
    return [{ cause: "api_version_ending" as const, provider_id: manifest.id, count: days }];
  });
}
