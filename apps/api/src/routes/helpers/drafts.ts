import type { AuditAction } from "@shoutory/core/audit/actions";
import { type Draft, draftSchema } from "@shoutory/core/content";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, type AppEnv, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { type Providers, resolveDraft } from "../../posts/resolve.js";
import { audited, type IpHmac } from "../labels/labels.js";
import { withoutUnreachable } from "../posts/reachable.js";

// A template or an idea starts a draft: no schedule, approval or operation, and a request needs its key as a duplicate
// does. Everything runs in the one transaction of the request, so a draft that fails part way is not
// left behind. The channels nobody can reach any more are left out and named.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const templateParams = z.strictObject({ workspace_id: uuid, template_id: uuid });
const ideaParams = z.strictObject({ workspace_id: uuid, idea_id: uuid });
const convertBody = z.strictObject({ channel_ids: z.array(uuid).min(1).max(20) });
const applyBody = z.strictObject({});

interface Made {
  id: string;
  version_id: string;
  dropped: string[];
}

interface Start {
  readonly draft: Draft;
  /** Set where the draft is a stored one, whose AI marks are trusted. */
  readonly source?: Draft;
}

async function create(tx: TenantTx, workspaceId: string, start: Start, providers: Providers, now: Date) {
  const { draft, source } = start;
  const { kept, dropped } = await withoutUnreachable(tx, workspaceId, draft);
  if (kept.variants.length === 0) {
    throw new Refusal("unprocessable_content", "every channel of the draft is unreachable", {
      details: { reason: "no_channel_left" },
    });
  }
  const { snapshot, hash } = await resolveDraft(
    tx,
    workspaceId,
    kept,
    providers,
    now,
    source ? { source } : {},
  );
  const made = await callDefiner<{ post_id: string; version_id: string }>(
    tx,
    "SELECT * FROM app.post_create($1, $2::jsonb, $3)",
    [workspaceId, JSON.stringify(snapshot), hash],
  );
  return { post: made.post_id, version: made.version_id, dropped };
}

interface Request {
  c: Context<AppEnv>;
  ipHmac: IpHmac;
  address: string;
}

// The audit names what the draft came from; the draft is in the details.
async function finish(
  tx: TenantTx,
  request: Request,
  made: Made,
  source: readonly [string, AuditAction, string],
) {
  await audited(tx, request, source, { post_id: made.id });
  return request.c.json({ data: made }, 201, { ETag: `"${made.version_id}"` });
}

// A label that goes away between the read and the set is a change under the copy, not a missing post.
async function setLabels(tx: TenantTx, workspaceId: string, post: string, labels: string[]): Promise<void> {
  try {
    await callDefiner(tx, "SELECT app.post_labels_set($1, $2, $3::uuid[])", [workspaceId, post, labels]);
  } catch (error) {
    if (error instanceof Refusal && error.code === "not_found") {
      throw new Refusal("conflict", "a label changed while the draft was made", {
        cause: error,
        details: { reason: "version_changed" },
      });
    }
    throw error;
  }
}

// The labels of a template that still exist; a deleted label is left out.
async function liveLabels(tx: TenantTx, workspaceId: string, ids: string[]): Promise<string[]> {
  const found = await tx.query<{ id: string }>(
    "SELECT id FROM app.labels WHERE workspace_id = $1 AND id = ANY ($2::uuid[])",
    [workspaceId, ids],
  );
  return found.rows.map((row) => row.id);
}

const templateSnapshot = z.object({
  variants: draftSchema.shape.variants,
  label_ids: z.array(uuid).default([]),
});

function registerApply(app: App, providers: Providers, ipHmac: IpHmac, now: () => Date): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/templates/{template_id}/apply",
    policy: "session",
    access: EDIT,
    params: templateParams,
    body: applyBody,
    status: 201,
    handler: async ({ c, tx, scope, params: path, clientAddress }) => {
      requireIdempotencyKey(c);
      const row = await tx.query<{ snapshot: unknown }>(
        "SELECT snapshot FROM app.templates WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, path.template_id],
      );
      const stored = templateSnapshot.safeParse(row.rows[0]?.snapshot);
      if (!row.rows[0]) throw new Refusal("not_found", "template row not visible");
      if (!stored.success) throw new Refusal("unprocessable_content", "the template is unreadable");
      const template = { variants: stored.data.variants };
      const start = { draft: template, source: template };
      const made = await create(tx, scope.workspaceId, start, providers, now());
      const labels = await liveLabels(tx, scope.workspaceId, stored.data.label_ids);
      await setLabels(tx, scope.workspaceId, made.post, labels);
      const result = { id: made.post, version_id: made.version, dropped: made.dropped };
      const source = ["template", "template.applied", path.template_id] as const;
      return finish(tx, { c, ipHmac, address: clientAddress }, result, source);
    },
  });
}

// The text of a draft made from an idea is its title, a blank line and its body.
const ideaText = (idea: { title: string; body: string }) =>
  idea.body === "" ? idea.title : `${idea.title}\n\n${idea.body}`;

function registerConvert(app: App, providers: Providers, ipHmac: IpHmac, now: () => Date): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/ideas/{idea_id}/convert",
    policy: "session",
    access: EDIT,
    params: ideaParams,
    body: convertBody,
    status: 201,
    handler: async ({ c, tx, scope, params: path, body, clientAddress }) => {
      requireIdempotencyKey(c);
      const channels = [...new Set(body.channel_ids)].sort();
      const row = await tx.query<{ title: string; body: string }>(
        "SELECT title, body FROM app.ideas WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, path.idea_id],
      );
      const idea = row.rows[0];
      if (!idea) throw new Refusal("not_found", "idea row not visible");
      const draft: Draft = {
        variants: channels.map((channel) => ({
          channel_id: channel,
          locale: null,
          post_type: "text",
          text: ideaText(idea),
          parts: [],
          settings: {},
          media: [],
        })),
      };
      const made = await create(tx, scope.workspaceId, { draft }, providers, now());
      await callDefiner(tx, "SELECT app.idea_link($1, $2, $3)", [scope.workspaceId, path.idea_id, made.post]);
      const result = { id: made.post, version_id: made.version, dropped: made.dropped };
      const source = ["idea", "idea.converted", path.idea_id] as const;
      return finish(tx, { c, ipHmac, address: clientAddress }, result, source);
    },
  });
}

export function registerDrafts(app: App, providers: Providers, ipHmac: IpHmac, now: () => Date): void {
  registerApply(app, providers, ipHmac, now);
  registerConvert(app, providers, ipHmac, now);
}
