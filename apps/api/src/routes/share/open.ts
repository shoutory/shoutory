import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { type App, defineRoute } from "../../http/define-route.js";
import {
  clearedNonceCookie,
  deviceCookie,
  digestOfSecret,
  newSecret,
  presentedDevice,
  secretSchema,
} from "../../portal/session.js";
import { answer, checkNonce } from "../portal/nonce.js";
import { callOpen, type OpenFamily, registerLinkPage, settleOpen } from "../portal/open-link.js";

// A share link is opened like a review link: by a POST from the page that loaded it, never by a GET, and the answer is
// one shape whether or not a link exists. A preview is consumed by its first open; a calendar is not, and the latest
// device to open it replaces the earlier one; a connect link keeps a session for each device that opened it.
const openBody = z.strictObject({
  token: secretSchema,
  kind: z.enum(["calendar", "preview", "connect"]),
  nonce: z.string().min(1).max(64).optional(),
  remember: z.boolean(),
});

interface Opening {
  readonly outcome: "opened" | "consumed" | "dead" | "unavailable";
  readonly own_device: boolean;
  readonly expires_at: Date | null;
}

interface Deps {
  readonly auth: AuthService;
  readonly pool: AppPool;
}

// A link that is dead keeps its tokens; a valid link of an archived workspace gives them back.
const SHARE_LINKS: OpenFamily = {
  ipScope: "share_ip",
  linkScope: "share_link",
  freeOutcomes: ["unavailable"],
  linkFreeOutcomes: [],
};

function registerOpen(app: App, deps: Deps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/share/open",
    policy: "portal",
    access: "none",
    body: openBody,
    handler: async ({ c, body, clientAddress }) => {
      const { throttle } = deps.auth;
      await throttle.spendIp("share_ip", clientAddress);
      checkNonce(c, body.nonce);
      const taken = await throttle.spend("share_link", body.token);
      const device = newSecret();
      const seen = await callOpen<Opening>(
        deps.pool,
        "share_open",
        "SELECT * FROM app.share_open($1, $2, $3, $4, $5, $6, $7)",
        [
          digestOfSecret(body.token),
          body.kind,
          digestOfSecret(device),
          presentedDevice(c.req.raw.headers) ?? null,
          c.get("requestId"),
          deps.auth.ipHmac(clientAddress),
          taken.remaining === 0,
        ],
      );
      await settleOpen(throttle, SHARE_LINKS, body.token, seen, clientAddress);
      if (seen.outcome === "consumed" && seen.own_device) return answer(c, "opened");
      if (seen.outcome !== "opened" || seen.expires_at === null) return answer(c, seen.outcome);
      const line = deviceCookie(device, body.remember, new Date(seen.expires_at), deps.auth.now());
      return answer(c, "opened", [line, clearedNonceCookie]);
    },
  });
}

export function registerShareOpen(app: App, auth: AuthService, pool: AppPool): void {
  const deps = { auth, pool };
  registerLinkPage(app, auth, "/api/share/page");
  registerOpen(app, deps);
}
