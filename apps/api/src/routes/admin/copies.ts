import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, type RouteAuth } from "../define-route.js";
import { callDefiner } from "../definer-refusal.js";
import { asAdmin } from "./admin.js";

const params = z.strictObject({ id: z.string().min(1).max(128) });

// A copy that vanished stays on the operator's list until it is dismissed or ages out.
export function registerCopies(app: App, auth: RouteAuth & { ipHmac(address: string): Buffer }): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/admin/copies/{id}/dismiss",
    policy: "session",
    access: "user",
    params,
    handler: ({ c, params: path, clientAddress, inUserTx }) =>
      asAdmin(inUserTx, async (tx) => {
        const { found } = await callDefiner<{ found: boolean }>(
          tx,
          "SELECT app.copy_dismiss($1, $2, $3) AS found",
          [path.id, c.get("requestId"), auth.ipHmac(clientAddress)],
        );
        if (!found) throw new Refusal("not_found", "no such copy");
        return { id: path.id };
      }),
  });
}
