import { parsePreviousPeppers, parseStorageEnv } from "@shoutory/core/config";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest, pepperVersion } from "@shoutory/core/crypto/digest";
import type { StorageDriver } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import { withAdvisoryLock } from "@shoutory/db/locks";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import {
  LEDGER_FOLDER,
  type Ownerless,
  ownerlessSubjects,
  type ReplayDeps,
  type ReplayResult,
  replayLedger,
} from "../jobs/restore-replay.js";
import type { LoadedRing } from "../keys/loader.js";
import { createLogger } from "../logging/logger.js";
import type { Composition } from "../main.js";
import { ACCESS_FOLDER } from "../restore/access-entry.js";
import { dropUnsent, endWaiting } from "../restore/end-waiting.js";
import { finishRestore } from "../restore/mark.js";
import { type AccessReport, replayAccess } from "../restore/replay-access.js";
import { openRestoreRevoke } from "../restore/revoke.js";
import { createLedgerDriver, createStorageDriver } from "../storage/driver.js";
import type { CliIo } from "./main.js";
import { openCustody } from "./secrets/check.js";

const noOwner = (kind: "workspace" | "organization", id: string) =>
  `${kind} ${id} has no Owner. Name one of its members: shoutory ${kind} set-owner ${id} --email <their address>`;

const LEDGERS = [
  ["erasure", LEDGER_FOLDER],
  ["access", ACCESS_FOLDER],
] as const;

type Ledger = (typeof LEDGERS)[number][0];

/** The ledgers whose storage holds nothing: a count of 0 from one of them would read as "nothing was missed". */
export async function absentLedgers(ledger: Pick<StorageDriver, "list">): Promise<Ledger[]> {
  const absent: Ledger[] = [];
  for (const [kind, folder] of LEDGERS)
    if ((await ledger.list(folder, { limit: 1 })).keys.length === 0) absent.push(kind);
  return absent;
}

const noLedger = (kind: Ledger) =>
  `there is no ${kind} ledger to replay. If this server has erased or revoked anything, its ledger storage is ` +
  "missing or is not the one it wrote: set it right and run `restore` again";

export function report(
  io: CliIo,
  result: ReplayResult & Ownerless,
  access: AccessReport,
  absent: readonly Ledger[],
): void {
  io.stdout(
    JSON.stringify({
      replayed: absent.includes("erasure") ? null : result.replayed,
      failed: result.failed.length + access.failed.length,
      access_replayed: absent.includes("access") ? null : access.replayed,
      workspaces_without_owner: result.ownerless,
      organizations_without_owner: result.ownerlessOrganizations,
    }),
  );
  for (const kind of absent) io.stderr(noLedger(kind));
  for (const one of result.failed) io.stderr(`ledger entry ${one.ledgerId} was not replayed: ${one.reason}`);
  for (const one of access.failed) io.stderr(`access entry ${one.id} was not replayed: ${one.reason}`);
  for (const note of access.notes) io.stderr(note);
  for (const id of result.ownerless) io.stderr(noOwner("workspace", id));
  for (const id of result.ownerlessOrganizations) io.stderr(noOwner("organization", id));
}

// The keyed id the erasure ledger names a subject by, under one pepper.
const subjectHmacUnder = (pepper: SealedSecret) => (id: string) =>
  Buffer.from(pepperDigest(pepper, "erasure_subject", id), "hex");

// What a replay needs of the peppers: the one in use, and each one used before.
function peppers(env: NodeJS.ProcessEnv, pepper: SealedSecret) {
  const previousPeppers = parsePreviousPeppers(env);
  return {
    pepper,
    previousPeppers,
    subjectHmac: subjectHmacUnder(pepper),
    older: previousPeppers.map((one) => ({
      version: pepperVersion(one),
      subjectHmac: subjectHmacUnder(one),
    })),
  };
}

// The erasures first: an account erased again takes no access to replay.
async function replay(io: CliIo, deps: Steps): Promise<number> {
  const absent = await absentLedgers(deps.ledger);
  const result = await replayLedger(deps);
  const access = await replayAccess(deps);
  report(io, { ...result, ...(await ownerlessSubjects(deps.pool)) }, access, absent);
  return result.failed.length + access.failed.length;
}

type Steps = ReplayDeps & Parameters<typeof replayAccess>[0];

const workspaceRow = z.object({ workspace_id: z.uuid() });

// Holds what an older copy may already have sent, one workspace at a time, and starts every feed afresh. A second run
// holds only what has come due since the first.
async function holdRestored(pool: AppPool): Promise<void> {
  const found = await withSystem(pool, "restore", (tx) =>
    tx.query("SELECT workspace_id FROM app.restore_workspaces()"),
  );
  for (const id of found.rows.map((row) => workspaceRow.parse(row).workspace_id))
    await withSystem(pool, "restore", (tx) => tx.query("SELECT app.restore_hold($1)", [id]));
  await withSystem(pool, "restore", (tx) => tx.query("SELECT app.restore_feeds()"));
}

async function restoreSteps(io: CliIo, deps: Steps): Promise<number> {
  // Nothing is sent from here until the last step: a run that stops half way leaves this set.
  await deps.pool.query("SELECT app.restore_begin()");
  // Before the replays and the holds, so that what they say themselves still goes out.
  await dropUnsent(deps.pool);
  if ((await replay(io, deps)) > 0) return 1;
  await holdRestored(deps.pool);
  await endWaiting(deps.pool, new Date());
  await finishRestore(deps.pool, deps.ledger);
  return 0;
}

/**
 * Run after a restore of a backup: it reads the erasure ledger objects, which live outside the backups, and erases again
 * what the restored database still holds of them, so a person erased after the backup stays erased. The API refuses
 * traffic and the worker sends nothing until it has finished. Workspaces and organizations are purged like the worker
 * purges them, provider tokens ended first. A person erased again may have been the Owner of a workspace in the backup:
 * the report lists each workspace left without an Owner. Exit 0 when every entry was replayed or recorded; 1 names the
 * entries that could not be, and leaves the restore unfinished for a second run.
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
  const config = parseStorageEnv(env);
  const storage = createStorageDriver(config);
  const ledger = createLedgerDriver(config);
  const key = new SealedSecret(pepper);
  const logger = createLogger({ secrets: [], stream: { write: (line) => io.stderr(line.trimEnd()) } });
  const purges = openRestoreRevoke({ env, pool: custody.pool, keys: custody.keys, pepper: key, logger });
  try {
    // One run at a time: two would each do again what the other had just done, over what a person set since.
    const ran = await withAdvisoryLock(custody.pool, "restore", () =>
      restoreSteps(io, {
        pool: custody.pool,
        storage,
        ledger,
        ...peppers(env, key),
        now: new Date(),
        logger,
        revoke: purges.revoke,
      }),
    );
    if (ran === undefined) io.stderr("a `restore` is already running: wait for it to end");
    return ran ?? 1;
  } finally {
    storage.close?.();
    ledger.close?.();
    try {
      await purges.close();
    } finally {
      await custody.close();
    }
  }
}
