import {
  type AuditKeys,
  type AuditSigner,
  checkHeadSignature,
  headMessage,
  headObjectBody,
  headObjectKey,
  INSTANCE_CHAIN,
  lastClosableDay,
  parseAuditKeys,
  parseHeadObject,
} from "@shoutory/core/audit/signing";
import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";

export interface CloseDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  readonly env: NodeJS.ProcessEnv;
  /** The clock: a day is signed only after a full UTC day has passed since it ended. */
  readonly now: Date;
  readonly logger?: Logger;
  /** Heads read per page; a test passes a small one. */
  readonly batch?: number;
}

const BATCH = 1_000;
const MAX_PAGES = 100;
const OBJECT_MAX_BYTES = 4_096;

interface Head {
  readonly workspace_id: string | null;
  readonly day: string;
  readonly head_hex: string;
}

const textStream = (text: string): ReadableStream<Uint8Array> =>
  new Response(text).body as ReadableStream<Uint8Array>;

const store = (
  deps: CloseDeps,
  head: Head,
  signature: Buffer,
  keyId: string,
): Promise<{ rows: { signed: boolean }[] }> =>
  withSystem(deps.pool, "audit_head_close", (tx) =>
    tx.query<{ signed: boolean }>(
      "SELECT app.audit_head_sign($1, $2::date, decode($3, 'hex'), $4, 'ed25519', $5) AS signed",
      [head.workspace_id, head.day, head.head_hex, signature, keyId],
    ),
  );

// An object left by a run that stopped before the signature was stored completes the row, and only when the object's
// head is the head the database holds and its signature verifies under a key we know; nothing is signed a second time.
async function completeFromObject(deps: CloseDeps, keys: AuditKeys, head: Head, key: string): Promise<void> {
  const stream = await deps.storage.get(key, { start: 0, end: OBJECT_MAX_BYTES - 1 });
  const found = stream === null ? undefined : parseHeadObject(await new Response(stream).text());
  const chain = head.workspace_id ?? INSTANCE_CHAIN;
  const facts = found && { chain, day: head.day, headHashHex: found.headHashHex, keyId: found.keyId };
  if (
    !found ||
    !facts ||
    found.headHashHex !== head.head_hex ||
    checkHeadSignature(keys, facts, found.signature) !== "valid"
  ) {
    deps.logger?.warn(
      { chain, day: head.day },
      "audit head object does not match its head; the day was not signed",
    );
    return;
  }
  await store(deps, head, found.signature, found.keyId);
}

// The object is written once and outside any transaction.
async function signOne(deps: CloseDeps, signer: AuditSigner, head: Head, key: string): Promise<void> {
  const chain = head.workspace_id ?? INSTANCE_CHAIN;
  const facts = { chain, day: head.day, headHashHex: head.head_hex, keyId: signer.keyId };
  const signature = signer.sign(headMessage(facts));
  try {
    await deps.storage.put(key, textStream(headObjectBody(facts, signature)), OBJECT_MAX_BYTES, {
      ifAbsent: true,
    });
  } catch (error) {
    if (error instanceof StorageError && error.kind === "exists") return;
    throw error;
  }
  const stored = await store(deps, head, signature, signer.keyId);
  if (!stored.rows[0]?.signed) {
    deps.logger?.warn({ chain, day: head.day }, "audit head changed before its signature was stored");
  }
}

async function closeOne(deps: CloseDeps, keys: AuditKeys, signer: AuditSigner, head: Head): Promise<void> {
  const broken = await withSystem(deps.pool, "audit_head_close", (tx) =>
    tx.query<{ broken: string | null }>("SELECT app.audit_head_check($1, $2::date) AS broken", [
      head.workspace_id,
      head.day,
    ]),
  );
  const chain = head.workspace_id ?? INSTANCE_CHAIN;
  if (broken.rows[0]?.broken) {
    deps.logger?.warn({ chain, day: head.day }, "audit chain is broken; the day was not signed");
    return;
  }
  const key = headObjectKey(chain, head.day);
  if (await deps.storage.head(key)) return completeFromObject(deps, keys, head, key);
  return signOne(deps, signer, head, key);
}

/** Signs the head of every closable chain-day that has no signature. With no key configured it signs nothing. */
export async function closeAuditHeads(deps: CloseDeps): Promise<void> {
  const keys = parseAuditKeys(deps.env);
  const { signer } = keys;
  if (!signer) {
    deps.logger?.info({}, "no audit signing key is configured; days stay unsigned");
    return;
  }
  const size = deps.batch ?? BATCH;
  let after: Head | undefined;
  // A head that fails is logged and the rest go on; the first failure is thrown after the last page so the job fails.
  let failure: unknown;
  for (let page = 0; page < MAX_PAGES; page++) {
    const heads = await withSystem(deps.pool, "audit_head_close", (tx) =>
      tx.query<Head>(
        `SELECT workspace_id, day::text AS day, encode(head_hash, 'hex') AS head_hex
         FROM app.audit_heads_unsigned($1::date, $2, $3::date, $4)`,
        [lastClosableDay(deps.now), size, after?.day ?? null, after?.workspace_id ?? null],
      ),
    );
    for (const head of heads.rows) {
      try {
        await closeOne(deps, keys, signer, head);
      } catch (error) {
        deps.logger?.error({ err: error, day: head.day }, "an audit day was not closed");
        failure ??= error;
      }
    }
    after = heads.rows[heads.rows.length - 1];
    if (!after || heads.rows.length < size) break;
  }
  if (failure !== undefined) throw failure;
}
