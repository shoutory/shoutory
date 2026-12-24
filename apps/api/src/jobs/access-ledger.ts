import type { SealedSecret } from "@shoutory/core/crypto";
import { listedPages, type StorageDriver, StorageError } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import {
  ACCESS_FOLDER,
  type AccessEntry,
  type AuditFacts,
  accessEntry,
  accessKey,
  writtenAt,
} from "../restore/access-entry.js";
import type { OutboxHandlers } from "./outbox-relay.js";

// Longer than the oldest backup an operator is told to keep, so a restore still finds what it has to do again.
const KEPT_MS = 35 * 86_400_000;
const ENTRY_BYTES = 8192;
const payloadSchema = z.object({ audit_id: z.uuid() });

interface Deps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  readonly pepper: SealedSecret;
}

async function writeEntry(storage: StorageDriver, entry: AccessEntry): Promise<void> {
  const body = new Blob([JSON.stringify(entry)]).stream() as ReadableStream<Uint8Array>;
  try {
    await storage.put(accessKey(entry), body, ENTRY_BYTES, { ifAbsent: true });
  } catch (error) {
    if (!(error instanceof StorageError && error.kind === "exists")) throw error;
  }
}

/** The relay's handler for an act that took access away: it retries until the entry is written. */
export function accessLedgerHandler(deps: Deps): OutboxHandlers[string] {
  return async (event) => {
    const { audit_id: id } = payloadSchema.parse(event.payload);
    const found = await withSystem(deps.pool, "access_ledger", (tx) =>
      tx.query<AuditFacts>(
        `SELECT at, action, organization_id, workspace_id, resource_kind, resource_id, metadata
           FROM app.access_entry_read($1)`,
        [id],
      ),
    );
    const facts = found.rows[0];
    if (facts) await writeEntry(deps.storage, accessEntry(id, facts, deps.pepper));
  };
}

/** Deletes the entries older than the time they are kept; the keys list oldest first. */
export async function sweepAccessEntries(storage: StorageDriver, now: Date): Promise<number> {
  const before = now.getTime() - KEPT_MS;
  let removed = 0;
  for await (const keys of listedPages(storage, ACCESS_FOLDER)) {
    for (const key of keys) {
      const at = writtenAt(key);
      if (at === undefined) continue;
      if (at >= before) return removed;
      await storage.delete(key);
      removed += 1;
    }
  }
  return removed;
}
