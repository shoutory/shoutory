import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { AuthService } from "../../auth/auth.js";
import type { Throttle } from "../../auth/throttle.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { issueNonce } from "./nonce.js";

type Scope = Parameters<Throttle["spend"]>[0];

/** What differs between the review links and the share links when a link is opened. */
export interface OpenFamily {
  readonly ipScope: Scope;
  readonly linkScope: Scope;
  /** The outcomes, besides `opened`, that give the address's token and the link's token back. */
  readonly freeOutcomes: readonly string[];
  /** The outcomes that give only the link's token back. */
  readonly linkFreeOutcomes: readonly string[];
}

interface Seen {
  readonly outcome: string;
  readonly own_device: boolean;
}

/** The page that loads a link hands out a nonce, and spends the read allowance of the address. */
export function registerLinkPage(app: App, auth: AuthService, path: string): void {
  defineRoute(app, {
    method: "get",
    path,
    policy: "portal",
    access: "none",
    handler: async ({ c, clientAddress }) => {
      await auth.throttle.spendIp("portal_read", clientAddress);
      return issueNonce(c);
    },
  });
}

/** Runs the definer that opens a link before any context exists; it answers one row whether or not a link exists. */
export async function callOpen<Row extends object>(
  pool: AppPool,
  purpose: "portal_open" | "share_open",
  sql: string,
  args: readonly unknown[],
): Promise<Row> {
  return withSystem(pool, purpose, async (tx) => {
    const found = await tx.query(sql, [...args]);
    const row = found.rows[0] as Row | undefined;
    if (!row) throw new Error(`${purpose} returned no row`);
    return row;
  });
}

/**
 * An open that did what a person does gives its tokens back, so a person does not use up the allowance of the people
 * who guess. It answers true when the open kept its tokens, which is a failure.
 */
export async function settleOpen(
  throttle: Throttle,
  family: OpenFamily,
  token: string,
  seen: Seen,
  address: string,
): Promise<boolean> {
  if (seen.outcome === "opened" || family.freeOutcomes.includes(seen.outcome)) {
    await throttle.refundIp(family.ipScope, address);
    await throttle.refund(family.linkScope, token);
    return false;
  }
  if (family.linkFreeOutcomes.includes(seen.outcome) || (seen.outcome === "consumed" && seen.own_device)) {
    await throttle.refund(family.linkScope, token);
    return false;
  }
  return true;
}
