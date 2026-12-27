import type { AuditAction } from "@shoutory/core/audit/actions";
import { LIST_BOUND } from "@shoutory/core/channels/disconnect";
import { instantText, QUEUE_LIMITS, queueSaveInput } from "@shoutory/core/queue";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { expectedNumber } from "../../posts/preconditions.js";
import { freeSlots, marginSeconds, QUEUES, readQueue } from "../../queue/queues.js";
import { registerArrange } from "./arrange.js";

// A queue is weekly slots in one zone for a set of channels. Reads need posts.view and every write posts.edit; the
// definers write and check the caller again. Each write audits after the definer, so the audit lock comes last.
type Providers = Readonly<Record<string, HealthProvider>>;
const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const queueParams = z.strictObject({ workspace_id: uuid, queue_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/queues";
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;

const updateInput = queueSaveInput.extend({ version: z.int().positive() });
const noBody = z.strictObject({});

const audited = (
  tx: TenantTx,
  action: AuditAction,
  id: string,
  c: { requestId: string; ip: Buffer },
  meta = {},
) =>
  tx.query("SELECT app.audit_insert($1, 'queue', $2, $3, $4, $5::jsonb)", [
    action,
    id,
    c.requestId,
    c.ip,
    JSON.stringify(meta),
  ]);

async function saved(tx: TenantTx, args: unknown[]): Promise<string> {
  const done = await tx
    .query<{ queue_id: string }>(
      "SELECT * FROM app.queue_save($1, $2, $3, $4, $5, $6::jsonb, $7::uuid[])",
      args,
    )
    .catch((error: unknown) => {
      throw definerRefusal(error) ?? error;
    });
  return done.rows[0]?.queue_id as string;
}

const jsonSlots = (slots: { weekday: number; local_time: string }[]) => JSON.stringify(slots);

function registerWrites(app: App, ipHmac: (address: string) => Buffer): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: EDIT,
    params: workspaceParams,
    body: queueSaveInput,
    status: 201,
    idempotent: "store",
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      const id = await saved(tx, [
        scope.workspaceId,
        null,
        body.name,
        body.tz,
        null,
        jsonSlots(body.slots),
        body.channel_ids,
      ]);
      await audited(tx, "queue.created", id, { requestId: c.get("requestId"), ip: ipHmac(clientAddress) });
      return readQueue(tx, scope.workspaceId, id);
    },
  });
  defineRoute(app, {
    method: "put",
    path: `${BASE}/{queue_id}`,
    policy: "session",
    access: EDIT,
    params: queueParams,
    body: updateInput,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      const id = await saved(tx, [
        scope.workspaceId,
        params.queue_id,
        body.name,
        body.tz,
        body.version,
        jsonSlots(body.slots),
        body.channel_ids,
      ]);
      await audited(tx, "queue.updated", id, { requestId: c.get("requestId"), ip: ipHmac(clientAddress) });
      return readQueue(tx, scope.workspaceId, id);
    },
  });
}

function registerDelete(app: App, ipHmac: (address: string) => Buffer): void {
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{queue_id}`,
    policy: "session",
    access: EDIT,
    params: queueParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      const version = expectedNumber(c);
      const done = await tx
        .query<{ name: string; unlinked: number }>("SELECT * FROM app.queue_delete($1, $2, $3)", [
          scope.workspaceId,
          params.queue_id,
          version,
        ])
        .catch((error: unknown) => {
          throw definerRefusal(error) ?? error;
        });
      const row = done.rows[0];
      await audited(
        tx,
        "queue.deleted",
        params.queue_id,
        { requestId: c.get("requestId"), ip: ipHmac(clientAddress) },
        { name: row?.name, unlinked: row?.unlinked },
      );
      return new Response(null, { status: 204 });
    },
  });
}

function registerPause(app: App, ipHmac: (address: string) => Buffer): void {
  for (const [name, action] of [
    ["pause", "queue.paused"],
    ["resume", "queue.resumed"],
  ] as const satisfies readonly (readonly [string, AuditAction])[]) {
    defineRoute(app, {
      method: "post",
      path: `${BASE}/{queue_id}/${name}`,
      policy: "session",
      access: EDIT,
      params: queueParams,
      body: noBody,
      handler: async ({ c, tx, scope, params, clientAddress }) => {
        requireIdempotencyKey(c);
        await tx
          .query(`SELECT app.${name}_queue($1, $2)`, [scope.workspaceId, params.queue_id])
          .catch((error: unknown) => {
            throw definerRefusal(error) ?? error;
          });
        await audited(tx, action, params.queue_id, {
          requestId: c.get("requestId"),
          ip: ipHmac(clientAddress),
        });
        return readQueue(tx, scope.workspaceId, params.queue_id);
      },
    });
  }
}

// What a pause holds back and what a resume would turn missed: the held posts, and the scheduled variants already past
// the workspace's lateness window, by the rule admission itself uses. What a restore holds waits for a person, paused
// or not.
const HELD_FROM = `FROM app.posts AS p
  JOIN app.post_variants AS v ON v.workspace_id = p.workspace_id AND v.post_id = p.id
  JOIN app.workspaces AS w ON w.id = p.workspace_id
  WHERE p.workspace_id = $1 AND p.queue_id = $2 AND p.deleted_at IS NULL AND p.status <> 'archived'
    AND v.schedule_state = 'scheduled' AND v.due_at IS NOT NULL AND v.restore_held_at IS NULL`;
const HELD_COUNT = `SELECT count(*)::int AS held ${HELD_FROM}`;
// One more than the bound is read, so a list that holds more says so.
const LATE = `SELECT v.id AS variant_id, v.post_id, v.due_at ${HELD_FROM}
    AND v.held_at IS NULL AND clock_timestamp() > v.due_at + w.lateness_tolerance
  ORDER BY v.due_at, v.id LIMIT ${LIST_BOUND + 1}`;

function registerList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    handler: async ({ c, tx, scope }) =>
      c.json({ data: (await tx.query(QUEUES, [scope.workspaceId, null])).rows }),
  });
}

function registerImpact(app: App): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{queue_id}/impact`,
    policy: "session",
    access: VIEW,
    params: queueParams,
    handler: async ({ tx, scope, params }) => {
      await readQueue(tx, scope.workspaceId, params.queue_id);
      const args = [scope.workspaceId, params.queue_id];
      const held = await tx.query<{ held: number }>(HELD_COUNT, args);
      const late = (await tx.query<{ variant_id: string; post_id: string; due_at: Date }>(LATE, args)).rows;
      return {
        held: held.rows[0]?.held ?? 0,
        would_miss: late.slice(0, LIST_BOUND).map((row) => ({
          variant_id: row.variant_id,
          post_id: row.post_id,
          due_at: instantText(row.due_at),
        })),
        truncated: late.length > LIST_BOUND,
      };
    },
  });
}

function registerFreeSlots(app: App, providers: Providers, now: () => Date): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{queue_id}/free-slots`,
    policy: "session",
    access: VIEW,
    params: queueParams,
    query: z.strictObject({
      post_id: uuid.optional(),
      limit: z
        .string()
        .regex(/^\d{1,2}$/)
        .transform(Number)
        .pipe(z.number().int().min(1).max(10))
        .default(5),
    }),
    handler: async ({ tx, scope, params, query }) => {
      const queue = await readQueue(tx, scope.workspaceId, params.queue_id);
      const margin =
        query.post_id === undefined
          ? 0
          : await marginSeconds(tx, scope.workspaceId, query.post_id, providers);
      const from = new Date(now().getTime() + margin * 1000);
      const free = (await freeSlots(tx, scope.workspaceId, queue, from, query.post_id)).slice(0, query.limit);
      if (free.length === 0) {
        throw new Refusal("unprocessable_content", "no free slot in the horizon", {
          details: { reason: "no_free_slot" },
        });
      }
      return { slots: free, horizon_days: QUEUE_LIMITS.horizonDays };
    },
  });
}

export function registerQueues(
  app: App,
  providers: Providers,
  options: { now?: () => number; auth: { ipHmac: (address: string) => Buffer } },
): void {
  const now = () => new Date(options.now?.() ?? Date.now());
  registerWrites(app, options.auth.ipHmac);
  registerDelete(app, options.auth.ipHmac);
  registerPause(app, options.auth.ipHmac);
  registerList(app);
  registerImpact(app);
  registerFreeSlots(app, providers, now);
  registerArrange(app, options.auth.ipHmac);
}
