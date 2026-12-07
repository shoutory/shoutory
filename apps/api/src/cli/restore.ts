import { parseStorageEnv } from "@shoutory/core/config";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { replayLedger } from "../jobs/restore-replay.js";
import type { LoadedRing } from "../keys/loader.js";
import { createLogger } from "../logging/logger.js";
import type { Composition } from "../main.js";
import { openRestoreRevoke } from "../restore/revoke.js";
import { createStorageDriver } from "../storage/driver.js";
import type { CliIo } from "./main.js";
import { openCustody } from "./secrets/check.js";

/**
 * Run after a restore of a backup: it reads the erasure ledger objects, which live outside the backups, and erases again
 * what the restored database still holds of them, so a person erased after the backup stays erased. The API refuses
 * traffic until every ledger entry is in the database. Workspaces and organizations are purged like the worker purges
 * them, provider tokens ended first. A person erased again may have been the Owner of a workspace in the backup: the
 * report lists each workspace left without an Owner. Exit 0 when every entry was replayed or recorded; 1 names the
 * entries that could not be.
 */
export async function restoreCommand(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  composition: Composition | undefined,
  loaded: LoadedRing,
): Promise<number> {
  const pepper = env.SHOUTORY_HMAC_PEPPER;
  if (!pepper) throw new Error("SHOUTORY_HMAC_PEPPER is not set; the ledger names subjects by keyed digest");
  const custody = await openCustody(env, io, composition, loaded);
  const storage = createStorageDriver(parseStorageEnv(env));
  const key = new SealedSecret(pepper);
  const logger = createLogger({ secrets: [], stream: { write: (line) => io.stderr(line.trimEnd()) } });
  const purges = openRestoreRevoke({ env, pool: custody.pool, keys: custody.keys, pepper: key, logger });
  try {
    const result = await replayLedger({
      pool: custody.pool,
      storage,
      now: new Date(),
      logger,
      subjectHmac: (id) => Buffer.from(pepperDigest(key, "erasure_subject", id), "hex"),
      revoke: purges.revoke,
    });
    io.stdout(
      JSON.stringify({
        replayed: result.replayed,
        failed: result.failed.length,
        workspaces_without_owner: result.ownerless,
      }),
    );
    for (const one of result.failed)
      io.stderr(`ledger entry ${one.ledgerId} was not replayed: ${one.reason}`);
    for (const id of result.ownerless)
      io.stderr(`workspace ${id} has no Owner: assign one (see the restore guide)`);
    return result.failed.length === 0 ? 0 : 1;
  } finally {
    storage.close?.();
    try {
      await purges.close();
    } finally {
      await custody.close();
    }
  }
}
