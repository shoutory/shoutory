import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import type { ConnectService } from "../../channels/connect.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { requirePortal } from "../../portal/session.js";

// What a client sees of a connect link and the one thing they can do with it: start the connect. Both answer only to a
// live session of the connect kind. The start takes no body, so there is no address to be sent on to.
export function registerShareConnect(app: App, auth: AuthService, connect: ConnectService): void {
  defineRoute(app, {
    method: "get",
    path: "/api/share/connect",
    policy: "portal",
    access: "none",
    handler: async ({ portal }) => {
      const page = await connect.linkPage(await requirePortal(portal, "connect"));
      return {
        provider: { id: page.providerId, name: page.name },
        instance_host: page.instanceHost,
        expires_at: page.expiresAt.toISOString(),
      };
    },
  });
  defineRoute(app, {
    method: "post",
    path: "/api/share/connect/start",
    policy: "portal",
    access: "none",
    body: z.strictObject({}),
    handler: async ({ portal, clientAddress }) => {
      const session = await requirePortal(portal, "connect");
      await auth.throttle.spendIp("connect_link_ip", clientAddress);
      await auth.throttle.spend("connect_link", session.grantId);
      return { authorize_url: await connect.startLink(session) };
    },
  });
}
