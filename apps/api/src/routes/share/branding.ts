import { brandingView } from "@shoutory/core/portal/view-model";
import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { requireShare, withPortal } from "../../portal/session.js";
import { type Served, serveStored } from "../portal/media.js";

// The agency's colours and name on a share page of any kind (calendar, preview, connect). They need no media storage.
export function registerShareBranding(app: App, pool: AppPool): void {
  defineRoute(app, {
    method: "get",
    path: "/api/share/branding",
    policy: "portal",
    access: "none",
    handler: async ({ portal }) => {
      const session = await requireShare(portal);
      const { view } = await withPortal(pool, session, (tx) =>
        callDefiner<{ view: unknown }>(tx, "SELECT app.share_branding($1, $2) AS view", [
          session.workspaceId,
          session.linkKind,
        ]),
      );
      return brandingView.parse(view);
    },
  });
}

// The stored logo, served as every other stored object a client is shown.
export function registerShareBrandingLogo(app: App, pool: AppPool, storage: StorageDriver): void {
  defineRoute(app, {
    method: "get",
    path: "/api/share/branding/logo",
    policy: "portal",
    access: "none",
    handler: async ({ c, portal }) => {
      const session = await requireShare(portal);
      const found = await withPortal(pool, session, (tx) =>
        callDefiner<Served>(tx, "SELECT * FROM app.share_branding_logo($1, $2)", [
          session.workspaceId,
          session.linkKind,
        ]),
      );
      return serveStored(storage, found, "stripped", c.req.header("if-none-match"));
    },
  });
}
