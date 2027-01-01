import { randomUUID } from "node:crypto";
import type { StorageDriver } from "@shoutory/core/storage";
import { type TenantCtx, type TenantTx, withTenant } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { CredentialService } from "../channels/credentials.js";
import type { HealthChecker, HealthProvider } from "../channels/health.js";
import { type PictureOf, pictureKeeper } from "../channels/picture.js";
import { storedLimits } from "../channels/stored-limits.js";
import type { Logger } from "../logging/logger.js";
import type { ImportFetch } from "../media/fetch.js";

// The most checks that wait on a network at one moment.
const AT_ONCE = 5;
// The longest one look at a channel may take in all. A token refresh is never cut short: its answer replaces the token.
const INSPECT_MS = 10_000;

const dueSchema = z.object({ workspace_id: z.uuid(), channel_id: z.uuid() });
type Due = z.infer<typeof dueSchema>;

export interface ChannelCheckJob {
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly checker: HealthChecker;
  readonly providers: Readonly<Record<string, HealthProvider>>;
  readonly limit: number;
  readonly inspectMs?: number | undefined;
  readonly closing?: AbortSignal | undefined;
  readonly credentials: CredentialService;
  /** Where the pictures of accounts are kept; absent, a check keeps none. */
  readonly storage?: StorageDriver | undefined;
  /** The egress of an address a member names; absent, no picture given as an address is fetched. */
  readonly mediaImportFetch?: ImportFetch | undefined;
  readonly scratchDir?: string | undefined;
}

// After the verdict is written, so a picture that cannot be read changes nothing of it.
async function keepPicture(job: ChannelCheckJob, of: PictureOf): Promise<void> {
  const { storage, mediaImportFetch: getFile, pool, logger, credentials, scratchDir } = job;
  if (storage === undefined) return;
  await pictureKeeper({ pool, storage, getFile, credentials, logger, scratchDir })(of);
}

function asJob<T>(pool: AppPool, workspaceId: string, run: (tx: TenantTx) => Promise<T>): Promise<T> {
  const ctx: TenantCtx = { principalKind: "job", principalId: randomUUID(), workspaceIds: [workspaceId] };
  return withTenant(pool, ctx, run);
}

// The one gate of a check, as for a check by hand: nothing for a channel another run or a person just took.
async function begin(tx: TenantTx, { workspace_id: ws, channel_id: id }: Due) {
  const answer = await tx.query<{
    provider_id: string;
    connection_state: string;
    wait_seconds: number | null;
  }>("SELECT * FROM app.channel_check_begin($1, $2)", [ws, id]);
  const found = answer.rows[0];
  if (found?.connection_state !== "connected" || found.wait_seconds !== null) return undefined;
  return { providerId: found.provider_id, stored: await storedLimits(tx, ws, id) };
}

// No transaction is open while a network answers.
async function check(job: ChannelCheckJob, due: Due): Promise<void> {
  const { workspace_id: ws, channel_id: id } = due;
  const begun = await asJob(job.pool, ws, (tx) => begin(tx, due));
  if (!begun || !Object.hasOwn(job.providers, begun.providerId)) return;
  const provider = job.providers[begun.providerId] as HealthProvider;
  const reading = await job.checker.confirmed(ws, id, provider, begun.stored, job.inspectMs ?? INSPECT_MS);
  const { snapshot } = reading;
  await asJob(job.pool, ws, (tx) =>
    tx.query("SELECT app.channel_health_record($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
      ws,
      id,
      reading.health,
      snapshot.manifestDigest,
      snapshot.apiVersion,
      snapshot.sunsetAt,
      JSON.stringify(snapshot.capabilities),
      JSON.stringify(snapshot.limits),
      reading.refused,
    ]),
  );
  await keepPicture(job, { workspaceId: ws, channelId: id, provider, address: reading.avatar });
}

// One channel's fault never stops the others. The error's name alone is logged: its message may quote the network.
async function checkLogged(job: ChannelCheckJob, due: Due): Promise<void> {
  try {
    await check(job, due);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    job.logger.error(
      {
        event: "channel_check_failed",
        workspaceId: due.workspace_id,
        channelId: due.channel_id,
        error: error.name,
      },
      "a channel could not be checked",
    );
  }
}

/** Looks at the channels with a post due soon, and at those not seen for a day, up to `limit` of them. */
export async function checkDueChannels(job: ChannelCheckJob): Promise<void> {
  const daily = Object.entries(job.providers)
    .filter(([, provider]) => provider.manifest.dailyCheck)
    .map(([id]) => id);
  const claimed = await withSystem(job.pool, "ledger", (tx) =>
    tx.query("SELECT * FROM app.channel_checks_due($1, $2)", [job.limit, daily]),
  );
  // The runners take from one list, so a slow network holds up one of them and no other check.
  const waiting = claimed.rows.map((row) => dueSchema.parse(row)).values();
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (const due of waiting) {
        if (job.closing?.aborted) break;
        await checkLogged(job, due);
      }
    }),
  );
}
