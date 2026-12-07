import type { StorageDriver } from "@shoutory/core/storage";
import { StorageError } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { Logger } from "../logging/logger.js";
import { deletePrefix } from "../storage/prefix.js";
import type { OutboxHandlers } from "./outbox-relay.js";

export interface ErasureDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  readonly now: Date;
  readonly logger?: Logger;
}

const BATCH = 50;
const LEDGER_FOLDER = "erasure-ledger/";
// A ledger row that has no object this long after it was written is reported and written again.
const UNWRITTEN_AFTER_MS = 10 * 60_000;

/** The folders a person's erasure removes: their picture and their own exports. */
const userFolders = (userId: string): string[] => [`users/${userId}/`, `exports/users/${userId}/`];

interface Queued {
  readonly request_id: string;
  readonly subject_kind: string;
  readonly subject_id: string;
}

// The person's objects go before their rows, so a failure leaves a request that is asked for again and no object whose
// owner is already gone.
export async function eraseUserObjects(deps: Pick<ErasureDeps, "storage">, userId: string): Promise<boolean> {
  for (const folder of userFolders(userId)) {
    if (!(await deletePrefix(deps.storage, folder)).complete) return false;
  }
  return true;
}

const eraseObjects = async (deps: ErasureDeps, request: Queued): Promise<boolean> =>
  request.subject_kind !== "user" || eraseUserObjects(deps, request.subject_id);

/** Applies every queued erasure, one request each in its own transaction; a request whose objects remain waits. */
export async function runErasures(deps: ErasureDeps): Promise<number> {
  const queued = await withSystem(deps.pool, "erasure", (tx) =>
    tx.query<Queued>("SELECT request_id, subject_kind, subject_id FROM app.erasure_requests_queued($1)", [
      BATCH,
    ]),
  );
  let applied = 0;
  for (const request of queued.rows) {
    if (!(await eraseObjects(deps, request))) continue;
    await withSystem(deps.pool, "erasure", (tx) =>
      tx.query("SELECT app.apply_erasure($1, $2)", [request.request_id, deps.now]),
    );
    applied += 1;
  }
  return applied;
}

const payloadSchema = z.object({ ledger_id: z.uuid() });
const objectKey = (ledgerId: string) => `${LEDGER_FOLDER}${ledgerId}.json`;

// The object holds no personal data: the kind, the keyed digest of the subject's id and the time.
async function writeLedgerObject(deps: ErasureDeps, ledgerId: string): Promise<void> {
  const row = await withSystem(deps.pool, "erasure", (tx) =>
    tx.query<{ kind: string; subject_hmac: Buffer; created_at: Date }>(
      "SELECT kind, subject_hmac, created_at FROM app.erasure_ledger_read($1)",
      [ledgerId],
    ),
  );
  const found = row.rows[0];
  if (!found) return;
  const body = JSON.stringify({
    kind: found.kind,
    subject_key_hmac: found.subject_hmac.toString("hex"),
    at: found.created_at.toISOString(),
  });
  try {
    await deps.storage.put(
      objectKey(ledgerId),
      new Blob([body]).stream() as ReadableStream<Uint8Array>,
      4096,
      {
        ifAbsent: true,
      },
    );
  } catch (error) {
    if (!(error instanceof StorageError && error.kind === "exists")) throw error;
  }
  await withSystem(deps.pool, "erasure", (tx) =>
    tx.query("SELECT app.erasure_ledger_mark_written($1)", [ledgerId]),
  );
}

/** The relay's handler for a written ledger row: it retries until the object is written, and a rerun changes nothing. */
export function ledgerHandler(deps: Omit<ErasureDeps, "now">): OutboxHandlers[string] {
  return async (event) => {
    const { ledger_id: ledgerId } = payloadSchema.parse(event.payload);
    await writeLedgerObject({ ...deps, now: new Date() }, ledgerId);
  };
}

/** Writes again every ledger row that still has no object, and reports it so an operator sees the lag. */
export async function sweepLedger(deps: ErasureDeps): Promise<number> {
  const stale = await withSystem(deps.pool, "erasure", (tx) =>
    tx.query<{ ledger_id: string }>("SELECT ledger_id FROM app.erasure_ledger_unwritten($1, $2)", [
      new Date(deps.now.getTime() - UNWRITTEN_AFTER_MS),
      BATCH,
    ]),
  );
  for (const row of stale.rows) {
    deps.logger?.error({ ledgerId: row.ledger_id }, "an erasure ledger row has no object");
    await writeLedgerObject(deps, row.ledger_id);
  }
  return stale.rows.length;
}
