import { pepperVersion } from "@shoutory/core/crypto/digest";
import { LABELLED_BY_FIRST } from "@shoutory/db/context/pepper";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { AuthService } from "../auth/auth.js";
import { Refusal } from "../errors/refusal.js";
import { type App, defineRoute } from "../http/define-route.js";
import { signerOf } from "../mail/unsubscribe-token.js";

// A bad token is a 404, not a validation error: the path says nothing a client could correct.
const params = z.strictObject({ token: z.string().max(256) });

// Mailbox providers post one-click requests (RFC 8058) from shared source addresses, so a valid token costs no bucket
// token: only the pepper holder mints one and the write is idempotent. A bad token spends the client's bucket, which
// limits guessing.
export function registerUnsubscribe(app: App, auth: AuthService, pool: AppPool): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/unsubscribe/{token}",
    policy: "public",
    access: "none",
    csrf: "token",
    params,
    handler: async ({ params: { token }, clientAddress }) => {
      const found = signerOf([auth.mail.pepper, ...(auth.mail.previousPeppers ?? [])], token);
      if (!found) {
        await auth.throttle.spendIp("unsubscribe", clientAddress);
        throw new Refusal("not_found", "no such unsubscribe link");
      }
      // The row is labelled with the pepper the link's digest was made with, which may be a previous one.
      await pool.query(`SELECT app.email_suppression_add($2, 'unsubscribe') ${LABELLED_BY_FIRST}`, [
        pepperVersion(found.pepper),
        found.digest,
      ]);
      return null;
    },
  });
}
