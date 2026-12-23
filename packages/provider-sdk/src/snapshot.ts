import { createHash } from "node:crypto";
import type { Manifest } from "./manifest/manifest.js";

const dayStart = (date: string): Date => new Date(`${date}T00:00:00Z`);

// The newest version by its introduction date whose sunset has not passed; the newest of all when every one has.
function versionInForce(manifest: Manifest, now: Date) {
  const newestFirst = [...manifest.apiVersions].sort((a, b) => (a.introduced < b.introduced ? 1 : -1));
  return newestFirst.find((v) => v.sunset === undefined || dayStart(v.sunset) > now) ?? newestFirst[0];
}

// A sunset takes effect at 00:00 UTC of its date.
export function pastSunset(manifest: Manifest, now: Date): boolean {
  if (manifest.sunset !== undefined && dayStart(manifest.sunset) <= now) return true;
  const sunset = versionInForce(manifest, now)?.sunset;
  return sunset !== undefined && dayStart(sunset) <= now;
}

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const byKey = (record: Readonly<Record<string, unknown>> = {}) =>
  Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1));

// The manifest's keys come out of the schema in one fixed order, so its digest is stable.
export function snapshotOf(manifest: Manifest, now: Date) {
  const version = versionInForce(manifest, now);
  return {
    manifestDigest: sha256(manifest),
    // What an approval binds: the settings a post can carry, their defaults and allowed values. A new limit or
    // capability is none of these, so it ends no approval.
    settingsDigest: sha256([byKey(manifest.providerDefault), byKey(manifest.settingsAllowed)]),
    apiVersion: version?.version ?? "none",
    sunsetAt: version?.sunset === undefined ? null : dayStart(version.sunset),
    capabilities: manifest.capabilities,
    limits: manifest.limits,
  };
}
