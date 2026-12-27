import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";

const params = z.strictObject({ organization_id: z.uuid().transform((id) => id.toLowerCase()) });
const typedName = z.strictObject({ typed_name: z.string().min(1).max(256) });

const GRACE_MS = 30 * 24 * 3600 * 1000;

interface DeletionDeps {
  readonly auth: Pick<AuthService, "ipHmac" | "subjectHmac">;
  readonly now: () => number;
}

// An organization's Owner types its name; every workspace of it enters its 30 days at once, and the Owner may restore
// them all within that time. The definer checks the caller is an Owner of this organization.
export function registerOrganizationDeletion(app: App, deps: DeletionDeps): void {
  registerState(app);
  registerRequest(app, deps);
  registerRestore(app, deps);
}

function registerState(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/organizations/{organization_id}/deletion",
    policy: "session",
    access: "user",
    params,
    handler: ({ params: { organization_id }, inUserTx }) =>
      inUserTx(async (tx) => {
        const found = await callDefiner<{ requested: Date | null }>(
          tx,
          "SELECT app.organization_deletion_state($1) AS requested",
          [organization_id],
        );
        const requested = found.requested;
        return {
          requested_at: requested,
          purge_after: requested === null ? null : new Date(requested.getTime() + GRACE_MS),
        };
      }),
  });
}

function registerRequest(app: App, deps: DeletionDeps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/organizations/{organization_id}/deletion",
    policy: "step_up",
    access: "user",
    params,
    body: typedName,
    status: 201,
    handler: ({ c, params: { organization_id }, body, clientAddress, inUserTx }) => {
      requireIdempotencyKey(c);
      return inUserTx(async (tx) => {
        const done = await callDefiner<{ purge_after: Date }>(
          tx,
          "SELECT app.request_organization_deletion($1, $2, $3, $4, $5, $6) AS purge_after",
          [
            organization_id,
            body.typed_name,
            new Date(deps.now()),
            c.get("requestId"),
            deps.auth.ipHmac(clientAddress),
            deps.auth.subjectHmac(organization_id),
          ],
        );
        return { id: organization_id, purge_after: done.purge_after };
      });
    },
  });
}

function registerRestore(app: App, deps: DeletionDeps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/organizations/{organization_id}/deletion/restore",
    policy: "step_up",
    access: "user",
    params,
    handler: ({ c, params: { organization_id }, clientAddress, inUserTx }) => {
      requireIdempotencyKey(c);
      return inUserTx(async (tx) => {
        await callDefiner(tx, "SELECT app.restore_organization($1, $2, $3, $4)", [
          organization_id,
          new Date(deps.now()),
          c.get("requestId"),
          deps.auth.ipHmac(clientAddress),
        ]);
        return { id: organization_id };
      });
    },
  });
}
