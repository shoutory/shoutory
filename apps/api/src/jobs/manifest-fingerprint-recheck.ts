import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";

// A provider manifest that changed since a grant was made ends that grant, so the target is approved again before it
// publishes. The definer revokes a page at a time; the run repeats until a page comes back short.
const PAGE_SIZE = 200;

export async function recheckManifests(deps: {
  readonly pool: AppPool;
  readonly logger: Logger;
  /** The resolved manifest digest of each provider the registry knows. */
  readonly digests: Readonly<Record<string, string>>;
}): Promise<{ revoked: number }> {
  const { pool, logger, digests } = deps;
  let revoked = 0;
  for (;;) {
    const page = await withSystem(
      pool,
      "maintenance",
      async (tx) =>
        (
          await tx.query<{ changed: number }>(
            "SELECT app.approval_manifest_recheck($1::jsonb, $2) AS changed",
            [JSON.stringify(digests), PAGE_SIZE],
          )
        ).rows[0]?.changed ?? 0,
    );
    revoked += page;
    if (page < PAGE_SIZE) break;
  }
  if (revoked > 0) logger.info({ revoked }, "approval grants ended by a manifest change");
  return { revoked };
}
