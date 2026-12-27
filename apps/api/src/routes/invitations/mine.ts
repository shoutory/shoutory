import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";

const params = z.strictObject({ invitation_id: z.uuid().transform((id) => id.toLowerCase()) });
const body = z.strictObject({ kind: z.enum(["workspace", "organization"]) });

const ACCEPT = {
  workspace: "SELECT app.invitation_accept_by_id($1, $2, $3) AS id",
  organization: "SELECT app.organization_invitation_accept_by_id($1, $2, $3) AS id",
} as const;

/** The invitations made to the signed-in person's own address, and the accept of one of them without its link. */
export function registerOwnInvitations(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/invitations",
    policy: "session",
    access: "user",
    handler: async ({ inUserTx }) => {
      const found = await inUserTx((tx) =>
        tx.query("SELECT kind, id, name, role, role_name, inviter, expires_at FROM app.my_invitations()"),
      );
      return found.rows;
    },
  });
  defineRoute(app, {
    method: "post",
    path: "/api/v1/invitations/{invitation_id}/accept",
    policy: "session",
    access: "user",
    params,
    body,
    handler: async ({ c, params: path, body: asked, clientAddress, inUserTx }) => {
      await auth.throttle.spendIp("link_confirm", clientAddress);
      await auth.throttle.spend("invite_accept", c.get("session").userId);
      const made = await inUserTx((tx) =>
        callDefiner<{ id: string }>(tx, ACCEPT[asked.kind], [
          path.invitation_id,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]),
      );
      return asked.kind === "workspace" ? { workspace_id: made.id } : { organization_id: made.id };
    },
  });
}
