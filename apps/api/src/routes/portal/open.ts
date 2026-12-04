import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Context } from "hono";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { cookieValue } from "../../auth/cookie.js";
import { Refusal } from "../../errors/refusal.js";
import { enqueueMail } from "../../mail/enqueue.js";
import { contactMailLocale, queueReviewMail } from "../../portal/review-mail.js";
import {
  clearedNonceCookie,
  deviceCookie,
  digestOfSecret,
  newNonce,
  newSecret,
  nonceCookie,
  nonceMatches,
  PORTAL_NONCE_COOKIE,
  presentedDevice,
  secretSchema,
} from "../../portal/session.js";
import { type App, type AppEnv, defineRoute } from "../define-route.js";

// A review link is opened by a POST from the page that loaded it, never by a GET: a mail scanner that fetches the
// link changes nothing. The page hands out a nonce in a cookie and in its body, and the POST must echo it, so a POST
// forged from another page or tool has no way to carry both. Everything here answers with the same shapes whether
// or not a link exists, and counts failures per address and per link.
const nonceField = z.string().min(1).max(64).optional();
const openBody = z.strictObject({ token: secretSchema, nonce: nonceField, remember: z.boolean() });
const newLinkBody = z.strictObject({ token: secretSchema, nonce: nonceField });

interface Opening {
  readonly outcome: "opened" | "consumed" | "dead" | "unknown";
  readonly own_device: boolean;
  readonly expires_at: Date | null;
  readonly workspace_id: string | null;
  readonly contact_email: string | null;
  readonly contact_locale: string | null;
}

function checkNonce(c: Context<AppEnv>, nonce: string | undefined): void {
  if (nonce === undefined || !nonceMatches(cookieValue(c.req.raw.headers, PORTAL_NONCE_COOKIE), nonce)) {
    throw new Refusal("link_unusable", "the request did not come from the page that was loaded", {
      details: { reason: "no_nonce" },
    });
  }
}

const answer = (c: Context<AppEnv>, state: string, cookies: readonly string[] = []): Response => {
  for (const line of cookies) c.header("set-cookie", line, { append: true });
  return c.json({ data: { state } }, 200);
};

interface Deps {
  readonly auth: AuthService;
  readonly pool: AppPool;
}

// The lockout notice goes only to the contact the link belongs to, names no link, and is bounded to one a day per link.
async function noticeLocked(deps: Deps, token: string, seen: Opening): Promise<void> {
  const { contact_email: email, contact_locale: locale, workspace_id: workspace } = seen;
  if (email === null || locale === null || workspace === null) return;
  if (!(await deps.auth.throttle.tryTake("portal_lock_notice", token))) return;
  await enqueueMail(
    deps.pool,
    {
      workspaceId: workspace,
      recipient: email,
      template: "portal_link_locked",
      locale: contactMailLocale(locale),
      vars: {},
    },
    deps.auth.mail,
  );
}

// A failure is a known link that is dead, or consumed without its own device cookie. It keeps its tokens; anything else
// gives them back, so a person who opens the link does not use up the allowance of the people who guess.
async function settle(deps: Deps, token: string, seen: Opening, drained: boolean, address: string) {
  const { throttle } = deps.auth;
  if (seen.outcome === "opened") {
    await throttle.refundIp("portal_ip", address);
    await throttle.refund("portal_link", token);
  } else if (seen.outcome === "unknown" || (seen.outcome === "consumed" && seen.own_device)) {
    await throttle.refund("portal_link", token);
  } else if (drained) {
    await noticeLocked(deps, token, seen);
  }
}

function registerPage(app: App, deps: Deps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/portal/page",
    policy: "portal",
    access: "none",
    handler: async ({ c, clientAddress }) => {
      await deps.auth.throttle.spendIp("portal_read", clientAddress);
      const nonce = newNonce();
      c.header("set-cookie", nonceCookie(nonce));
      return { nonce };
    },
  });
}

function registerOpen(app: App, deps: Deps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/portal/open",
    policy: "portal",
    access: "none",
    body: openBody,
    handler: async ({ c, body, clientAddress }) => {
      const { throttle } = deps.auth;
      await throttle.spendIp("portal_ip", clientAddress);
      checkNonce(c, body.nonce);
      const taken = await throttle.spend("portal_link", body.token);
      const device = newSecret();
      const seen = await withSystem(deps.pool, "portal_open", async (tx) => {
        const found = await tx.query<Opening>("SELECT * FROM app.portal_open($1, $2, $3, $4, $5, $6)", [
          digestOfSecret(body.token),
          digestOfSecret(device),
          presentedDevice(c.req.raw.headers) ?? null,
          c.get("requestId"),
          deps.auth.ipHmac(clientAddress),
          taken.remaining === 0,
        ]);
        const row = found.rows[0];
        if (!row) throw new Error("portal_open returned no row");
        return row;
      });
      await settle(deps, body.token, seen, taken.remaining === 0, clientAddress);
      // The device that opened the link already holds its session, so asking again answers the same and sets nothing.
      if (seen.outcome === "consumed" && seen.own_device) return answer(c, "opened");
      if (seen.outcome !== "opened" || seen.expires_at === null) {
        return answer(c, seen.outcome === "consumed" ? "consumed" : "dead");
      }
      const line = deviceCookie(device, body.remember, new Date(seen.expires_at), deps.auth.now());
      return answer(c, "opened", [line, clearedNonceCookie]);
    },
  });
}

// The answer is the same for every link and the statements are the same up to the definer call; only a row from it
// queues a mail, so the answer never says whether one went out.
function registerNewLink(app: App, deps: Deps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/portal/new-link",
    policy: "portal",
    access: "none",
    body: newLinkBody,
    handler: async ({ c, body, clientAddress }) => {
      const { throttle } = deps.auth;
      await throttle.spendIp("portal_ip", clientAddress);
      checkNonce(c, body.nonce);
      // The lock of a link never reaches this form, so it cannot tell a guesser which links are locked and a
      // client whose link was locked by someone else can still ask for a new one.
      await throttle.spend("portal_new_link", body.token);
      const fresh = newSecret();
      await withSystem(deps.pool, "portal_link", async (tx) => {
        const found = await tx.query<{ workspace_id: string; contact_email: string; contact_locale: string }>(
          "SELECT * FROM app.portal_request_new_link($1, $2, $3, $4)",
          [
            digestOfSecret(body.token),
            digestOfSecret(fresh),
            c.get("requestId"),
            deps.auth.ipHmac(clientAddress),
          ],
        );
        const row = found.rows[0];
        if (!row) return;
        await queueReviewMail(
          tx,
          deps.auth,
          { workspaceId: row.workspace_id, email: row.contact_email, locale: row.contact_locale },
          fresh,
        );
      });
      return answer(c, "sent");
    },
  });
}

function registerSession(app: App, deps: Deps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/portal/session",
    policy: "portal",
    access: "none",
    handler: async ({ portal, clientAddress }) => {
      await deps.auth.throttle.spendIp("portal_read", clientAddress);
      const session = await portal();
      return session ? { state: "ready", expires_at: session.expiresAt.toISOString() } : { state: "none" };
    },
  });
}

export function registerPortalOpen(app: App, auth: AuthService, pool: AppPool): void {
  const deps = { auth, pool };
  registerPage(app, deps);
  registerOpen(app, deps);
  registerNewLink(app, deps);
  registerSession(app, deps);
}
