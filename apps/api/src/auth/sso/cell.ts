import { AsyncLocalStorage } from "node:async_hooks";
import type { ReasonCode } from "@shoutory/core/reasons/catalog";
import type { SsoReason } from "./refusal.js";

/** What the provider's answer decided about the person, for the steps that run once the library made the session. */
export interface SsoDecision {
  readonly outcome: "existing" | "link" | "create";
  readonly userId: string | undefined;
  readonly sub: string;
  readonly groups: readonly string[];
}

/** The word the browser is sent back with when a step refuses. */
export type SsoFailure = Extract<
  ReasonCode,
  | "unverified"
  | "address_refused"
  | "no_access"
  | "provider_refused"
  | "account_suspended"
  | "link_expired"
  | "unavailable"
>;

/** What one company sign-in learns while the library runs it; the handler reads it afterwards. */
export interface SsoCell {
  /** The provider of the organization that owns the verified domain of the address; set by the start. */
  providerId: string | undefined;
  /** Who the audit row of an account taken over names; set by the way back. */
  caller: { readonly requestId: string; readonly ipHmac: Buffer } | undefined;
  /** The `iss` the provider put on its authorization response, if any. */
  responseIssuer: string | undefined;
  /** The refresh token the provider issued with the code, if any; sealed after the session exists. */
  refreshToken: string | undefined;
  decision: SsoDecision | undefined;
  /** The key the library files the account under. */
  accountKey: string | undefined;
  failure: SsoFailure | undefined;
  /** The finer word of the step that refused, for the log. */
  refusal: SsoReason | undefined;
}

const cells = new AsyncLocalStorage<SsoCell>();

export const newSsoCell = (providerId?: string, responseIssuer?: string): SsoCell => ({
  providerId,
  caller: undefined,
  responseIssuer,
  refreshToken: undefined,
  decision: undefined,
  accountKey: undefined,
  failure: undefined,
  refusal: undefined,
});

export const withSsoCell = <T>(cell: SsoCell, run: () => Promise<T>): Promise<T> => cells.run(cell, run);
export const currentSsoCell = (): SsoCell | undefined => cells.getStore();
