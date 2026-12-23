import { AsyncLocalStorage } from "node:async_hooks";
import type { AppPool } from "@shoutory/db/pool";
import { Refusal } from "../../errors/refusal.js";
import { ipSubject, type Throttle } from "../throttle.js";

/** Who is registering: the address and request of the call that reaches the library, which has no way to carry them. */
export interface Caller {
  readonly address: string;
  readonly requestId: string;
}
const callers = new AsyncLocalStorage<Caller>();
export const withCaller = <T>(caller: Caller, run: () => Promise<T>): Promise<T> => callers.run(caller, run);
export const currentCaller = (): Caller | undefined => callers.getStore();

type Kind = "cimd" | "dcr";
export interface RegistrationAudit {
  registered(clientId: string, kind: Kind): Promise<void>;
  refused(kind: Kind, reason: string): Promise<void>;
  /** A request turned away before it was looked at. A flood writes one row an hour for an address, under one cap. */
  paced(kind: Kind, reason: "throttled" | "too_large"): Promise<void>;
}

/** The audit log's reference column holds 128 characters, so a longer client_id cannot be recorded and is refused. */
export const CLIENT_ID_MAX = 128;

// An unauthenticated party registers, so the actor is the client and the row carries the address only as a keyed digest.
export function registrationAudit(
  pool: AppPool,
  ipHmac: (address: string) => Buffer,
  throttle: Throttle,
): RegistrationAudit {
  const write = async (action: string, ref: string, metadata: Record<string, string>) => {
    const caller = currentCaller();
    try {
      await pool.query("SELECT app.audit_insert_instance($1, 'oauth_client', $2, $3, $4, $5)", [
        action,
        ref,
        caller?.requestId ?? null,
        caller === undefined ? null : ipHmac(caller.address),
        JSON.stringify(metadata),
      ]);
    } catch (error) {
      throw new Refusal("service_unavailable", "the audit write failed", {
        cause: error,
        details: { cause: "audit_unavailable" },
      });
    }
  };
  const refused = (kind: Kind, reason: string) =>
    write("oauth.client_refused", "unregistered", { kind, reason });
  return {
    registered: (clientId, kind) => write("oauth.client_registered", clientId, { kind }),
    refused,
    // The address's bucket is tried first, so one address cannot use up the cap of all of them.
    async paced(kind, reason) {
      const caller = currentCaller();
      if (caller === undefined) throw new Refusal("internal_error", "a turned away request has no caller");
      const due =
        (await throttle.tryTake("oauth_refused_ip", ipSubject(caller.address))) &&
        (await throttle.tryTake("oauth_refused_global", "all"));
      if (due) await refused(kind, reason);
    },
  };
}
