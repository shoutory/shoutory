import { createHash, timingSafeEqual } from "node:crypto";
import type { SealedSecret } from "@shoutory/core/crypto";
import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import type { AuthService } from "../auth/auth.js";
import { Refusal } from "../errors/refusal.js";
import { type App, defineRoute } from "../http/define-route.js";
import type { Logger } from "../logging/logger.js";
import type { RestoreCheck } from "../restore/guard.js";
import { statusReport } from "./status.js";

export interface StatusRouteDeps {
  readonly pool: AppPool;
  readonly manifests: readonly Manifest[];
  readonly ledger?: StorageDriver | undefined;
  readonly restore?: RestoreCheck | undefined;
  readonly auth: AuthService;
  readonly logger: Logger;
  /** Unset: the instance has no such address. */
  readonly token: SealedSecret | undefined;
  /** Only a test sets it; otherwise the time is the database's. */
  readonly now?: (() => number) | undefined;
}

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

// Digests of one length, compared in constant time, so a guess learns nothing of the token.
function assertToken(header: string | undefined, token: SealedSecret): void {
  const given = /^Bearer (.+)$/.exec(header ?? "")?.[1] ?? "";
  if (!timingSafeEqual(digest(given), digest(token.expose())))
    throw new Refusal("unauthenticated", "the status token is wrong or missing");
}

export function registerStatus(app: App, deps: StatusRouteDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/statusz",
    policy: "public",
    access: "none",
    handler: async ({ c, clientAddress }) => {
      if (deps.token === undefined) throw new Refusal("not_found", "no status token is set");
      await deps.auth.throttle.spendIp("ip", clientAddress);
      assertToken(c.req.header("authorization"), deps.token);
      const { pool, ledger, restore, logger } = deps;
      const now = deps.now && new Date(deps.now());
      const { manifests } = deps;
      const { causes, unavailable } = await statusReport({ pool, manifests, ledger, restore, logger, now });
      // One body either way: a monitor that reads the status code alone still rings, and a cause that could not be
      // read is never reported as all being well.
      const unread = unavailable.length === 0 ? {} : { unavailable };
      // A version that ends later is listed but is no fault today, so alone it does not ring.
      const faults = causes.filter(({ cause }) => cause !== "api_version_ending");
      return c.json({ data: { causes, ...unread } }, faults.length + unavailable.length === 0 ? 200 : 503);
    },
  });
}
