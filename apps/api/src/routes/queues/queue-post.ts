import { instantText } from "@shoutory/core/queue";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT, type Scoped } from "../../http/define-route.js";
import { type LinkDeps, type LinkWarning, withShortLinks } from "../../links/short-links.js";
import { versionOfSender } from "../../posts/preconditions.js";
import { allocate, type Given, planOf } from "../../queue/queue-post.js";
import { holdingQueue, marginSeconds } from "../../queue/queues.js";
import { warningsOutput } from "../posts/publish.js";

// Adds a post to a queue: at the next free slot, at a slot the member named from the offered ones, or at a date of the
// member's own (which is no slot). The route computes the candidates; the definer claims one and schedules the post.
type Providers = Readonly<Record<string, HealthProvider>>;
type Options = {
  now?: () => number;
  links: LinkDeps | undefined;
  auth: { ipHmac: (address: string) => Buffer };
};
const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid, post_id: uuid });

const body = z
  .strictObject({
    queue_id: uuid
      .optional()
      .describe("Left out: the one queue, not paused, that holds every channel of the post."),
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

const output = z.object({
  post_id: z.string(),
  queue_id: z.string(),
  slot_at: z.string().nullable(),
  variant_ids: z.array(z.string()),
  due_at: z.string().nullable(),
  outcome: z.enum(["scheduled", "needs_approval"]),
  warnings: warningsOutput,
});

const SECOND_MS = 1000;

/** The queue the caller named, else the one that holds the channels of the post's chosen targets. */
async function queueOf(
  tx: TenantTx,
  workspaceId: string,
  postId: string,
  given: z.output<typeof body>,
): Promise<string> {
  if (given.queue_id !== undefined) return given.queue_id;
  const targets = await tx.query<{ channel_id: string }>(
    `SELECT DISTINCT channel_id FROM app.post_variants
      WHERE workspace_id = $1 AND post_id = $2 AND ($3::uuid[] IS NULL OR id = ANY ($3))`,
    [workspaceId, postId, given.variant_ids ?? null],
  );
  // No target read is no post read: every queue would hold none of its channels.
  if (targets.rows.length === 0) throw new Refusal("not_found", "post row not visible");
  const channels = targets.rows.map((row) => row.channel_id);
  const held = await holdingQueue(tx, workspaceId, channels);
  if (typeof held === "string") {
    throw new Refusal("unprocessable_content", `add to queue refused: ${held}`, {
      details: { reason: held },
    });
  }
  return held.id;
}

interface Queued {
  readonly given: z.output<typeof body>;
  readonly postId: string;
  readonly providers: Providers;
  readonly now: () => Date;
  readonly audit: { requestId: string; ip: Buffer };
  /** The version the sender read, when they named one. */
  readonly sent: string | undefined;
}

async function claim(
  tx: TenantTx,
  workspaceId: string,
  version: string,
  call: Queued,
  warnings: LinkWarning[],
) {
  const { postId } = call;
  const given: Given = { ...call.given, queue_id: await queueOf(tx, workspaceId, postId, call.given) };
  const lead = await marginSeconds(tx, workspaceId, postId, call.providers);
  const from = new Date(call.now().getTime() + lead * SECOND_MS);
  const plan = await planOf(tx, { workspaceId, postId, given, from });
  const done = await allocate(tx, { workspaceId, given, postId, plan, lead, version });
  const slot = done.slot_at ? instantText(done.slot_at) : null;
  await tx.query("SELECT app.audit_insert('post.queued', 'post', $1, $2, $3, $4::jsonb)", [
    postId,
    call.audit.requestId,
    call.audit.ip,
    JSON.stringify({ queue_id: given.queue_id, slot_at: slot, variants: done.picked }),
  ]);
  const due = plan.date === undefined ? null : instantText(new Date(plan.date.due_at));
  return {
    post_id: postId,
    queue_id: given.queue_id,
    slot_at: slot,
    variant_ids: done.picked,
    due_at: slot ?? due,
    outcome: done.outcome,
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

// A provider of short links is asked only where a queue can take the post.
function queueWithLinks(scoped: Scoped, links: LinkDeps | undefined, call: Queued) {
  const input = {
    postId: call.postId,
    variantIds: call.given.variant_ids,
    providers: call.providers,
    now: call.now,
    sent: call.sent,
    precheck: async (tx: TenantTx, scope: { workspaceId: string }) =>
      void (await queueOf(tx, scope.workspaceId, call.postId, call.given)),
  };
  return withShortLinks(
    scoped,
    links,
    input,
    (tx, scope, version, warnings) => claim(tx, scope.workspaceId, version, call, warnings),
    { answer: true },
  );
}

export function registerQueuePost(app: App, providers: Providers, options: Options): void {
  const now = () => new Date(options.now?.() ?? Date.now());
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/queue",
    policy: "either",
    scope: "posts:schedule",
    publicApi: true,
    idempotent: "store",
    ifMatch: "optional",
    output,
    access: { ...EDIT, split: true },
    params,
    body,
    handler: async ({ c, scoped, params: ids, body: given, clientAddress }) => {
      const audit = { requestId: c.get("requestId"), ip: options.auth.ipHmac(clientAddress) };
      const call = { given, postId: ids.post_id, providers, now, audit, sent: versionOfSender(c) };
      const { result } = await queueWithLinks(scoped, options.links, call);
      return result;
    },
  });
}
