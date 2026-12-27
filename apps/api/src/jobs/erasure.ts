import type { StorageDriver } from "@shoutory/core/storage";
import { StorageError } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { Logger } from "../logging/logger.js";
import { deletePrefix } from "../storage/prefix.js";
import { tryLedger } from "./ledger-trial.js";
import type { OutboxHandlers } from "./outbox-relay.js";
import { type PurgeDeps, purgeSubjects } from "./purge.js";

/** `revoke`, `closing` and `over` are those of a purge, which an erasure runs for the person's own organizations. */
export interface ErasureDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  /** The ledger's own driver: it is tried before anything is removed. */
  readonly ledger: StorageDriver;
  readonly now: Date;
  readonly logger?: Logger;
  readonly revoke?: NonNullable<PurgeDeps["revoke"]>;
  readonly closing?: PurgeDeps["closing"];
  readonly over?: PurgeDeps["over"];
}

/** What writes the ledger's objects: here `storage` is the ledger's driver. */
interface ObjectDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  readonly logger?: Logger;
}

const BATCH = 50;
const RUN_MS = 10 * 60_000;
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

/** The person's own organizations: personal, with nobody else in them. They are erased with the person. */
export const personalOrganizations = (pool: AppPool, userId: string): Promise<string[]> =>
  withSystem(pool, "erasure", async (tx) => {
    const found = await tx.query<{ ids: string[] }>("SELECT app.personal_organizations($1) AS ids", [userId]);
    return found.rows[0]?.ids ?? [];
  });

// The person's own organizations are read while their membership still says which they are, then purged at once. No
// other subject is purged here: what else is due waits for the purge job.
async function applyErasure(deps: ErasureDeps, request: Queued): Promise<void> {
  const own =
    request.subject_kind === "user" ? await personalOrganizations(deps.pool, request.subject_id) : [];
  await withSystem(deps.pool, "erasure", (tx) =>
    tx.query("SELECT app.apply_erasure($1, $2)", [request.request_id, deps.now]),
  );
  await purgeSubjects(
    deps,
    own.map((id) => ({ kind: "organization" as const, subject_id: id })),
  );
}

interface Queue<T> {
  readonly name: string;
  readonly page: (after: string | null) => Promise<T[]>;
  readonly id: (item: T) => string;
  readonly run: (item: T) => Promise<boolean>;
}

// Reads page after page until none is left or the run has taken its time. A failure never holds back the items behind
// it, and the run ends as failed once all were tried. Returns how many were done.
async function drain<T>(logger: Logger | undefined, queue: Queue<T>): Promise<number> {
  const until = Date.now() + RUN_MS;
  let after: string | null = null;
  let done = 0;
  let failed = 0;
  while (Date.now() < until) {
    const items = await queue.page(after);
    if (items.length === 0) break;
    for (const item of items) {
      after = queue.id(item);
      try {
        if (await queue.run(item)) done += 1;
      } catch (error) {
        logger?.error({ err: error, id: after }, `${queue.name} failed`);
        failed += 1;
      }
    }
  }
  if (failed > 0) throw new Error(`${failed} of ${queue.name} failed`);
  return done;
}

const queuedAfter = (deps: ErasureDeps, after: string | null): Promise<Queued[]> =>
  withSystem(deps.pool, "erasure", async (tx) => {
    const found = await tx.query<Queued>(
      "SELECT request_id, subject_kind, subject_id FROM app.erasure_requests_queued($1, $2)",
      [BATCH, after],
    );
    return found.rows;
  });

/** Applies every queued erasure, one request each in its own transaction; a request whose objects remain waits. */
export function runErasures(deps: ErasureDeps): Promise<number> {
  return drain(deps.logger, {
    name: "erasures",
    page: (after) => queuedAfter(deps, after),
    id: (request) => request.request_id,
    run: async (request) => {
      await tryLedger(deps.ledger);
      if (!(await eraseObjects(deps, request))) return false;
      await applyErasure(deps, request);
      return true;
    },
  });
}

const payloadSchema = z.object({ ledger_id: z.uuid() });
const objectKey = (ledgerId: string) => `${LEDGER_FOLDER}${ledgerId}.json`;

// The object holds no personal data: the kind, the keyed digest of the subject's id and the time.
async function writeLedgerObject(deps: ObjectDeps, ledgerId: string): Promise<void> {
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
export function ledgerHandler(deps: ObjectDeps): OutboxHandlers[string] {
  return async (event) => {
    const { ledger_id: ledgerId } = payloadSchema.parse(event.payload);
    await writeLedgerObject(deps, ledgerId);
  };
}

type SweepDeps = ObjectDeps & { readonly now: Date };

const unwrittenAfter = (deps: SweepDeps, after: string | null): Promise<string[]> =>
  withSystem(deps.pool, "erasure", async (tx) => {
    const found = await tx.query<{ ledger_id: string }>(
      "SELECT ledger_id FROM app.erasure_ledger_unwritten($1, $2, $3)",
      [new Date(deps.now.getTime() - UNWRITTEN_AFTER_MS), BATCH, after],
    );
    return found.rows.map((row) => row.ledger_id);
  });

/** Writes again every ledger row that still has no object, and reports it so an operator sees the lag. */
export function sweepLedger(deps: SweepDeps): Promise<number> {
  return drain(deps.logger, {
    name: "erasure ledger objects",
    page: (after) => unwrittenAfter(deps, after),
    id: (ledgerId) => ledgerId,
    run: async (ledgerId) => {
      deps.logger?.error({ ledgerId }, "an erasure ledger row has no object");
      await writeLedgerObject(deps, ledgerId);
      return true;
    },
  });
}
