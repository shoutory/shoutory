import { instantText, occurrenceAt, QUEUE_LIMITS } from "@shoutory/core/queue";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../define-route.js";
import { definerRefusal } from "../definer-refusal.js";
import { requireIdempotencyKey } from "../idempotency-key.js";
import { workspaceDue } from "../operations/operations.js";
import { type LinkDeps, withShortLinks } from "../posts/short-links.js";
import { freeSlots, marginSeconds, readQueue, slotsOfRow } from "./queues.js";

// Adds a post to a queue: at the next free slot, at a slot the member named from the offered ones, or at a date of the
// member's own (which is no slot). The route computes the candidates; the definer claims one and schedules the post.
type Providers = Readonly<Record<string, HealthProvider>>;
const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid, post_id: uuid });

const body = z
  .strictObject({
    queue_id: uuid,
    slot_at: z.iso.datetime().optional(),
    local_due: z.string().max(32).optional(),
    due_tz: z.string().max(64).optional(),
    fold: z.enum(["earlier", "later"]).optional(),
    variant_ids: z.array(uuid).min(1).max(100).optional(),
    require_approval: z.boolean().optional(),
  })
  .refine(
    (given) => given.slot_at === undefined || given.local_due === undefined,
    "one of slot_at and local_due",
  )
  .refine(
    (given) => given.local_due !== undefined || (given.due_tz === undefined && given.fold === undefined),
    {
      message: "due_tz and fold go with local_due",
    },
  );
type Given = z.infer<typeof body>;

const refused = (reason: string) =>
  new Refusal("unprocessable_content", `add to queue refused: ${reason}`, { details: { reason } });

interface Plan {
  readonly candidates: string[];
  readonly mode: "slot" | "date";
  readonly date: Awaited<ReturnType<typeof workspaceDue>> | undefined;
}

// The instants the definer may take from: the member's date, the one slot named, or the free slots in order.
export async function planOf(
  tx: TenantTx,
  args: { workspaceId: string; postId: string; given: Given; at: Date; from: Date },
): Promise<Plan> {
  const { workspaceId, postId, given, at, from } = args;
  const queue = await readQueue(tx, workspaceId, given.queue_id);
  if (given.local_due !== undefined) {
    const date = await workspaceDue(tx, workspaceId, given.local_due, given.fold, given.due_tz);
    return { candidates: [date.due_at], mode: "date", date };
  }
  if (given.slot_at !== undefined) {
    const named = occurrenceAt(slotsOfRow(queue), queue.tz, given.slot_at);
    if (named === null) throw refused("slot_not_in_queue");
    return { candidates: [named], mode: "slot", date: undefined };
  }
  const free = await freeSlots(tx, workspaceId, queue, at, from, postId);
  if (free.length === 0) throw refused("no_free_slot");
  return { candidates: free.slice(0, QUEUE_LIMITS.candidates), mode: "slot", date: undefined };
}

interface Allocation {
  slot_at: Date | null;
  picked: string[];
  outcome: "scheduled" | "needs_approval";
}

export async function allocate(
  tx: TenantTx,
  args: { workspaceId: string; given: Given; postId: string; plan: Plan; lead: number; version: string },
): Promise<Allocation> {
  const { workspaceId, given, postId, plan, lead, version } = args;
  const done = await tx
    .query<Allocation>(
      "SELECT * FROM app.allocate_queue_slot($1, $2, $3, $4, $5::timestamptz[], $6, $7, $8::uuid[], $9, $10, $11, $12)",
      [
        workspaceId,
        given.queue_id,
        postId,
        plan.mode,
        plan.candidates,
        lead,
        version,
        given.variant_ids ?? null,
        plan.date?.local_due ?? null,
        plan.date?.due_tz ?? null,
        plan.date?.chosen ?? null,
        given.require_approval === true,
      ],
    )
    .catch((error: unknown) => {
      throw definerRefusal(error) ?? error;
    });
  const row = done.rows[0];
  if (row === undefined) throw new Error("the queue answered nothing");
  return row;
}

const SECOND_MS = 1000;

export function registerQueuePost(
  app: App,
  providers: Providers,
  options: { now?: () => number; links: LinkDeps | undefined; auth: { ipHmac: (address: string) => Buffer } },
): void {
  const now = () => new Date(options.now?.() ?? Date.now());
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/queue",
    policy: "session",
    access: { ...EDIT, split: true },
    params,
    body,
    handler: async ({ c, scoped, params: ids, body: given, clientAddress }) => {
      requireIdempotencyKey(c);
      const input = { postId: ids.post_id, variantIds: given.variant_ids, providers, now };
      const { result, warnings } = await withShortLinks(
        scoped,
        options.links,
        input,
        async (tx, scope, version) => {
          const lead = await marginSeconds(tx, scope.workspaceId, ids.post_id, providers);
          const at = now();
          const from = new Date(at.getTime() + lead * SECOND_MS);
          const plan = await planOf(tx, {
            workspaceId: scope.workspaceId,
            postId: ids.post_id,
            given,
            at,
            from,
          });
          const done = await allocate(tx, {
            workspaceId: scope.workspaceId,
            given,
            postId: ids.post_id,
            plan,
            lead,
            version,
          });
          const slot = done.slot_at ? instantText(done.slot_at) : null;
          await tx.query("SELECT app.audit_insert('post.queued', 'post', $1, $2, $3, $4::jsonb)", [
            ids.post_id,
            c.get("requestId"),
            options.auth.ipHmac(clientAddress),
            JSON.stringify({ queue_id: given.queue_id, slot_at: slot, variants: done.picked }),
          ]);
          const due = plan.date === undefined ? null : instantText(new Date(plan.date.due_at));
          return {
            post_id: ids.post_id,
            queue_id: given.queue_id,
            slot_at: slot,
            variant_ids: done.picked,
            due_at: slot ?? due,
            outcome: done.outcome,
          };
        },
      );
      return warnings.length === 0 ? result : { ...result, warnings };
    },
  });
}
