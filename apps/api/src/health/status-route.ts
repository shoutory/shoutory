import { createHash, timingSafeEqual } from "node:crypto";
import type { SealedSecret } from "@shoutory/core/crypto";
import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import type { AuthService } from "../auth/auth.js";
import { Refusal } from "../errors/refusal.js";
import { type App, defineRoute } from "../routes/define-route.js";
import { statusCauses } from "./status.js";

export interface StatusRouteDeps {
  readonly pool: AppPool;
  readonly ledger?: StorageDriver | undefined;
  readonly auth: AuthService;
  /** Unset: the instance has no such address. */
  readonly token: SealedSecret | undefined;
  readonly now: () => number;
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
      const { pool, ledger } = deps;
      const causes = await statusCauses({ pool, ledger, now: new Date(deps.now()) });
      // One body either way: a monitor that reads the status code alone still rings.
      return c.json({ data: { causes } }, causes.length === 0 ? 200 : 503);
    },
  });
}
