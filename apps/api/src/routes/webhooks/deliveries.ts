import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { signedPageQuery } from "../../http/input.js";
import { PageResult } from "../../public/v1/envelope.js";
import { ACCESS, ACCESS_SPLIT, BASE, endpointParams, held, notAGrant, SCOPE, uuid } from "./endpoints.js";
import { spendSend } from "./spend.js";

// The log of what was sent to an endpoint, one row for each attempt, and the way to send an event again. A row holds
// no body: the address and the secrets are read when an attempt is made.
type IpHmac = (address: string) => Buffer;

const LOG = `${BASE}/{id}/deliveries`;
const deliveryParams = z.strictObject({ workspace_id: uuid, id: uuid, delivery_id: uuid });

const deliveryOutput = z.object({
  id: z.string(),
  event_id: z.string(),
  event_type: z.string(),
  sequence: z.number().int(),
  attempt: z.number().int(),
  status: z.enum(["pending", "delivered", "failed", "cancelled"]),
  class: z.string().nullable(),
  response_status: z.number().int().nullable(),
  excerpt: z.string(),
  attempted_at: z.string().nullable(),
  next_attempt_at: z.string().nullable(),
  duration_ms: z.number().int().nullable(),
});

// A row taken for sending has its start time already, which is not an attempt until its outcome is written.
const COLUMNS = `id, event_id, event_type, sequence::int AS sequence, attempt, status, class,
  response_code AS response_status, response_excerpt AS excerpt,
  CASE WHEN class IS NOT NULL THEN attempted_at END AS attempted_at, next_attempt_at, duration_ms,
  event_created_at::text AS event_at`;

type Row = Omit<z.infer<typeof deliveryOutput>, "attempted_at" | "next_attempt_at"> & {
  attempted_at: Date | null;
  next_attempt_at: Date | null;
  event_at: string;
};

const shape = (row: Row) => ({
  ...row,
  attempted_at: row.attempted_at?.toISOString() ?? null,
  next_attempt_at: row.next_attempt_at?.toISOString() ?? null,
});

async function delivery(tx: TenantTx, workspaceId: string, id: string) {
  const found = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM app.webhook_deliveries WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, id],
  );
  const row = found.rows[0];
  if (row === undefined) throw new Refusal("not_found", "no such delivery");
  return shape(row);
}

function registerLog(app: App): void {
  defineRoute(app, {
    method: "get",
    path: LOG,
    ...SCOPE,
    page: true,
    output: deliveryOutput,
    access: ACCESS,
    params: endpointParams,
    query: signedPageQuery,
    handler: async ({ c, tx, scope, params, query, position }) => {
      notAGrant(c);
      await held(tx, scope.workspaceId, params.id);
      const found = await tx.query<Row>(
        `SELECT ${COLUMNS} FROM app.webhook_deliveries WHERE workspace_id = $1 AND endpoint_id = $2
           AND ($3::timestamptz IS NULL OR (event_created_at, id) < ($3::timestamptz, $4::uuid))
         ORDER BY event_created_at DESC, id DESC LIMIT $5`,
        [scope.workspaceId, params.id, position?.createdAt ?? null, position?.id ?? null, query.limit],
      );
      return new PageResult(found.rows.map(shape), query.limit, (row) => ({
        createdAt: String(row.event_at),
        id: String(row.id),
      }));
    },
  });
}

function registerRedeliver(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${LOG}/{delivery_id}/redeliver`,
    ...SCOPE,
    idempotent: "store",
    status: 202,
    output: deliveryOutput,
    access: ACCESS_SPLIT,
    params: deliveryParams,
    body: z.strictObject({}),
    handler: async ({ c, scoped, params, clientAddress }) => {
      notAGrant(c);
      // The limits are spent in a transaction of their own, so the endpoint is not locked while they are taken. Asked
      // as a read: a token spent twice harms nothing, so a refusal after it leaves the key free.
      await scoped(false, async (tx, scope) => {
        await held(tx, scope.workspaceId, params.id);
        await spendSend(tx, scope.workspaceId, params.id);
      });
      return scoped(
        true,
        async (tx, scope) => {
          const made = await callDefiner<{ id: string }>(
            tx,
            "SELECT app.webhook_redeliver($1, $2, $3, $4, $5, $6) AS id",
            [
              scope.workspaceId,
              params.id,
              params.delivery_id,
              c.get("requestId"),
              ipHmac(clientAddress),
              new Date(),
            ],
          );
          return delivery(tx, scope.workspaceId, made.id);
        },
        { answer: true },
      );
    },
  });
}

export function registerWebhookDeliveries(app: App, deps: { readonly ipHmac: IpHmac }): void {
  registerLog(app);
  registerRedeliver(app, deps.ipHmac);
}
