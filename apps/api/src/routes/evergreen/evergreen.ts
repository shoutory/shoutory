import type { AuditAction } from "@shoutory/core/audit/actions";
import { heldWindowSeconds, planPool } from "@shoutory/core/evergreen/pick";
import { instantText } from "@shoutory/core/queue";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { factsOf, type PoolRow, providerLimits } from "../../evergreen/facts.js";
import { type App, type AppEnv, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { requireNoVariables } from "../../posts/resolve.js";

// A pool of published posts that refills the free slots of one queue. Reads need posts.view and every write posts.edit;
// the definers write and check the caller again. The preview of a pool's next picks is planned by the code the worker
// plans with, from the facts the worker reads, and writes nothing.
type IpHmac = (address: string) => Buffer;
type Providers = Readonly<Record<string, HealthProvider>>;
const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const poolParams = z.strictObject({ workspace_id: uuid, pool_id: uuid });
const itemParams = z.strictObject({ workspace_id: uuid, pool_id: uuid, item_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/evergreen-pools";
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;

const MIN_GAP = z.int().min(1).max(365);
const createBody = z.strictObject({ queue_id: uuid, min_gap_days: MIN_GAP });
const updateBody = z.strictObject({ min_gap_days: MIN_GAP, version: z.int().positive() });
const addBody = z.strictObject({ post_id: uuid });

const POOLS = `SELECT p.id, p.queue_id, q.name AS queue_name, p.min_gap_days, p.version, p.last_fill_at,
    p.last_fill_status, p.created_by, pv.facts,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id', i.id, 'post_id', i.post_id, 'last_used_at', i.last_used_at,
        'uses', i.uses, 'text', left(coalesce(f.snapshot #>> '{draft,variants,0,text}', ''), 140))
        -- A post removed from a channel is passed over, so the screen says so on its row.
        || CASE WHEN EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = i.workspace_id
            AND v.post_id = i.post_id AND v.presence <> 'present')
          THEN jsonb_build_object('blocked', 'source_deleted') ELSE '{}'::jsonb END
        ORDER BY i.last_used_at, i.id)
      FROM app.evergreen_items AS i
      JOIN app.post_versions AS f ON f.workspace_id = i.workspace_id AND f.id = i.source_version_id
      WHERE i.workspace_id = p.workspace_id AND i.pool_id = p.id), '[]'::jsonb) AS items
  FROM app.evergreen_pools AS p
  JOIN app.queues AS q ON q.workspace_id = p.workspace_id AND q.id = p.queue_id
  LEFT JOIN LATERAL (SELECT to_jsonb(f) AS facts FROM app.evergreen_pool_preview($1, p.id, $3) AS f) AS pv ON true
  WHERE p.workspace_id = $1 AND ($2::uuid IS NULL OR p.id = $2::uuid)
  ORDER BY p.created_at, p.id LIMIT 20`;

interface Request {
  c: Context<AppEnv>;
  ipHmac: IpHmac;
  address: string;
}
const audited = (tx: TenantTx, request: Request, action: AuditAction, kind: string, id: string) =>
  tx.query("SELECT app.audit_insert($1, $2, $3, $4, $5, '{}'::jsonb)", [
    action,
    kind,
    id,
    request.c.get("requestId"),
    request.ipHmac(request.address),
  ]);

// The pool as listed, with the plan for its next week: what would be made and why a slot would stay free.
async function readPools(
  tx: TenantTx,
  workspaceId: string,
  poolId: string | null,
  providers: Providers,
  now: Date,
) {
  const limits = providerLimits(Object.values(providers).map((provider) => provider.manifest));
  const listed = (
    await tx.query<{ id: string; facts: PoolRow | null }>(POOLS, [
      workspaceId,
      poolId,
      heldWindowSeconds(limits),
    ])
  ).rows;
  return listed.map(({ facts, ...row }) => {
    const plan = facts === null ? undefined : planPool(factsOf(facts), instantText(now), limits);
    return {
      ...row,
      plan_status: plan?.status ?? null,
      next_picks: (plan?.picks ?? []).map((pick) => ({ slot: pick.slot, item_id: pick.itemId })),
      held_back: plan?.misses ?? [],
    };
  });
}

async function readOne(tx: TenantTx, workspaceId: string, poolId: string, providers: Providers, now: Date) {
  const [row] = await readPools(tx, workspaceId, poolId, providers, now);
  if (row === undefined) throw new Refusal("not_found", "pool row not visible");
  return row;
}

function registerPoolCreate(app: App, providers: Providers, ipHmac: IpHmac, now: () => Date): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: EDIT,
    params: workspaceParams,
    body: createBody,
    status: 201,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      requireIdempotencyKey(c);
      // The definer answers the pool a member already made with the same gap for this queue, which is a repeated request:
      // it is answered again and audited once.
      const kept = await tx.query(
        `SELECT 1 FROM app.evergreen_pools WHERE workspace_id = $1 AND queue_id = $2 AND min_gap_days = $3
           AND created_by = $4`,
        [scope.workspaceId, body.queue_id, body.min_gap_days, scope.principalId],
      );
      const made = await callDefiner<{ pool_id: string }>(
        tx,
        "SELECT * FROM app.evergreen_pool_save($1, NULL, $2, $3, NULL)",
        [scope.workspaceId, body.queue_id, body.min_gap_days],
      );
      if (kept.rowCount === 0) {
        await audited(
          tx,
          { c, ipHmac, address: clientAddress },
          "evergreen.pool_created",
          "evergreen_pool",
          made.pool_id,
        );
      }
      return readOne(tx, scope.workspaceId, made.pool_id, providers, now());
    },
  });
}

function registerPoolUpdate(app: App, providers: Providers, ipHmac: IpHmac, now: () => Date): void {
  defineRoute(app, {
    method: "put",
    path: `${BASE}/{pool_id}`,
    policy: "session",
    access: EDIT,
    params: poolParams,
    body: updateBody,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      await callDefiner(tx, "SELECT * FROM app.evergreen_pool_save($1, $2, NULL, $3, $4)", [
        scope.workspaceId,
        params.pool_id,
        body.min_gap_days,
        body.version,
      ]);
      await audited(
        tx,
        { c, ipHmac, address: clientAddress },
        "evergreen.pool_updated",
        "evergreen_pool",
        params.pool_id,
      );
      return readOne(tx, scope.workspaceId, params.pool_id, providers, now());
    },
  });
}

function registerPoolDelete(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{pool_id}`,
    policy: "session",
    access: EDIT,
    params: poolParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      await callDefiner(tx, "SELECT app.evergreen_pool_delete($1, $2)", [scope.workspaceId, params.pool_id]);
      await audited(
        tx,
        { c, ipHmac, address: clientAddress },
        "evergreen.pool_deleted",
        "evergreen_pool",
        params.pool_id,
      );
      return new Response(null, { status: 204 });
    },
  });
}

function registerItemWrites(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{pool_id}/items`,
    policy: "session",
    access: EDIT,
    params: poolParams,
    body: addBody,
    status: 201,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      requireIdempotencyKey(c);
      await requireNoVariables(tx, scope.workspaceId, body.post_id, "published");
      const added = await callDefiner<{ id: string }>(tx, "SELECT app.evergreen_item_add($1, $2, $3) AS id", [
        scope.workspaceId,
        params.pool_id,
        body.post_id,
      ]);
      await audited(
        tx,
        { c, ipHmac, address: clientAddress },
        "evergreen.item_added",
        "evergreen_item",
        added.id,
      );
      const item = await tx.query(
        "SELECT i.id, i.pool_id, i.post_id, i.last_used_at, i.uses FROM app.evergreen_items AS i WHERE i.workspace_id = $1 AND i.id = $2",
        [scope.workspaceId, added.id],
      );
      return item.rows[0];
    },
  });
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{pool_id}/items/{item_id}`,
    policy: "session",
    access: EDIT,
    params: itemParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      const here = await tx.query(
        "SELECT 1 FROM app.evergreen_items WHERE workspace_id = $1 AND pool_id = $2 AND id = $3",
        [scope.workspaceId, params.pool_id, params.item_id],
      );
      if (here.rowCount === 0) throw new Refusal("not_found", "item row not visible");
      await callDefiner(tx, "SELECT app.evergreen_item_remove($1, $2)", [scope.workspaceId, params.item_id]);
      await audited(
        tx,
        { c, ipHmac, address: clientAddress },
        "evergreen.item_removed",
        "evergreen_item",
        params.item_id,
      );
      return new Response(null, { status: 204 });
    },
  });
}

function registerRead(app: App, providers: Providers, now: () => Date): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    handler: async ({ c, tx, scope }) =>
      c.json({ data: await readPools(tx, scope.workspaceId, null, providers, now()) }),
  });
}

export function registerEvergreen(
  app: App,
  providers: Providers,
  options: { now?: () => number; auth: { ipHmac: IpHmac } },
): void {
  const now = () => new Date(options.now?.() ?? Date.now());
  registerRead(app, providers, now);
  registerPoolCreate(app, providers, options.auth.ipHmac, now);
  registerPoolUpdate(app, providers, options.auth.ipHmac, now);
  registerPoolDelete(app, options.auth.ipHmac);
  registerItemWrites(app, options.auth.ipHmac);
}
