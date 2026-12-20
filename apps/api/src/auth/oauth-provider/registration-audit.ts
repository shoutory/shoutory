import { AsyncLocalStorage } from "node:async_hooks";
import type { AppPool } from "@shoutory/db/pool";
import { Refusal } from "../../errors/refusal.js";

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
}

/** The audit log's reference column holds 128 characters, so a longer client_id cannot be recorded and is refused. */
export const CLIENT_ID_MAX = 128;

// An unauthenticated party registers, so the actor is the client and the row carries the address only as a keyed digest.
export function registrationAudit(pool: AppPool, ipHmac: (address: string) => Buffer): RegistrationAudit {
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
  return {
    registered: (clientId, kind) => write("oauth.client_registered", clientId, { kind }),
    refused: (kind, reason) => write("oauth.client_refused", "unregistered", { kind, reason }),
  };
}
