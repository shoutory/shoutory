import { AsyncLocalStorage } from "node:async_hooks";
import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import type { DBAdapter, DBAdapterInstance, DBTransactionAdapter } from "better-auth";
import { APIError } from "better-auth/api";

interface Clause {
  field: string;
  value: unknown;
  [key: string]: unknown;
}
interface Call {
  model: string;
  where?: Clause[];
  data?: Record<string, unknown>;
  update?: Record<string, unknown>;
}
type Method = (call: Call) => Promise<unknown>;
type Digest = (raw: unknown) => string;

const requester = new AsyncLocalStorage<string>();

/** Runs a code request so that the row it creates keeps the address it came from. */
export const fromRequester = <T>(address: string, run: () => Promise<T>): Promise<T> =>
  requester.run(address, run);

// The presented value is always hashed, so a digest read from the database is never accepted as a code.
const hashedCall = (call: Call, digest: Digest): Call => {
  if (call.model !== "deviceCode" || !call.where) return call;
  const where = call.where.map((clause) =>
    clause.field === "deviceCode" ? { ...clause, value: digest(clause.value) } : clause,
  );
  return { ...call, where };
};

const created = (call: Call, digest: Digest): Call => {
  if (call.model !== "deviceCode" || !call.data) return call;
  const data = {
    ...call.data,
    deviceCode: digest(call.data.deviceCode),
    requestAddress: requester.getStore() ?? null,
  };
  return { ...call, data };
};

const METHODS = [
  "findOne",
  "findMany",
  "update",
  "updateMany",
  "delete",
  "deleteMany",
  "count",
  "consumeOne",
  "incrementOne",
] as const;

// The library reads the status and then writes by id alone, and ignores what the write returns, so two decisions at
// one moment would both count. A status is written only while the code is pending, and the loser is told so.
const decidedOnce = (update: Method): Method => {
  return async (call) => {
    if (call.model !== "deviceCode" || call.update?.status === undefined) return update(call);
    const pending = { field: "status", value: "pending" };
    const written = await update({ ...call, where: [...(call.where ?? []), pending] });
    if (!written) {
      throw new APIError("BAD_REQUEST", {
        error: "invalid_request",
        error_description: "the code is already decided",
      });
    }
    return written;
  };
};

// Patched in place, as the session wrapper does, because the library's schema check holds this very object.
function patch<A extends DBAdapter | DBTransactionAdapter>(adapter: A, digest: Digest): A {
  const target = adapter as unknown as Record<string, Method>;
  for (const name of METHODS) {
    const inner = target[name];
    if (inner) target[name] = (call) => inner(hashedCall(call, digest));
  }
  const update = target.update;
  if (update) target.update = decidedOnce(update);
  const create = target.create;
  if (create) target.create = (call) => create(created(call, digest));
  const transaction = (adapter as { transaction?: DBAdapter["transaction"] }).transaction;
  if (transaction) {
    (adapter as { transaction: DBAdapter["transaction"] }).transaction = (callback) =>
      transaction((trx) => callback(patch(trx, digest)));
  }
  return adapter;
}

/** The adapter wrapper that keeps a device code in the database only as its HMAC under the pepper. */
export function digestDeviceCodes(factory: DBAdapterInstance, pepper: SealedSecret): DBAdapterInstance {
  const digest: Digest = (raw) => pepperDigest(pepper, "device_code", String(raw));
  return (options) => patch(factory(options), digest);
}
