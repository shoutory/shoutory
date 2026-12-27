import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type StatusDeps, storeCauses } from "../../health/status.js";
import { type App, defineRoute, type RouteAuth } from "../../http/define-route.js";
import type { Logger } from "../../logging/logger.js";
import { asAdmin } from "./admin.js";

const params = z.strictObject({ id: z.string().min(1).max(128) });

// A copy that vanished stays on the operator's list until it is dismissed or ages out.
export function registerCopies(
  app: App,
  auth: RouteAuth & { ipHmac(address: string): Buffer },
  status: StatusDeps & { readonly logger: Logger },
): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/admin/copies/{id}/dismiss",
    policy: "session",
    access: "user",
    params,
    handler: async ({ c, params: path, clientAddress, inUserTx }) => {
      await asAdmin(inUserTx, async (tx) => {
        const { found } = await callDefiner<{ found: boolean }>(
          tx,
          "SELECT app.copy_dismiss($1, $2, $3) AS found",
          [path.id, c.get("requestId"), auth.ipHmac(clientAddress)],
        );
        if (!found) throw new Refusal("not_found", "no such copy");
      });
      // The stored answer still names this copy: it is worked out again rather than waited out.
      // The dismissal is kept by now, so a failure here is not the person's: the stored answer ages out by itself.
      await storeCauses(status).catch((error: unknown) =>
        status.logger.error({ err: error }, "the causes could not be stored after a dismissal"),
      );
      return { id: path.id };
    },
  });
}
