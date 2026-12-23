import { createHash } from "node:crypto";
import type { Cells } from "@shoutory/core/import/columns";
import { z } from "zod";
import type { ResolvedKey } from "../auth/api-key.js";
import type { RouteAnswer } from "../routes/define-route.js";
import { checkCells } from "../routes/imports/check.js";
import { zoneOf } from "../routes/operations/operations.js";
import { activitySchema } from "../routes/posts/activity.js";
import type { LinkWarning } from "../routes/posts/short-links.js";
import type { Call } from "./call.js";
import { files, importItems, itemLimit, itemsOutput, mediaUrls, wantedOf } from "./media-items.js";
import { type OutcomeTarget, outcomeOfPost } from "./outcome.js";
import {
  asRecord,
  dataOf,
  failureOf,
  notFound,
  OUTCOMES,
  type Outcome,
  pageOf,
  ToolFailure,
} from "./result.js";
import { claimNextFree, queueFor } from "./slots.js";
import { idempotencyKey, postId, type ToolDef, tool, workspaceId } from "./tool.js";

const SET_LABELS = "SELECT app.post_labels_set($1, $2, $3::uuid[])";
const SET_CAMPAIGN = "SELECT app.post_campaign_set($1, $2, $3)";
const MAX_ROWS = 50;
const ROW_WORKERS = 6;
const MAX_LABELS = 10;
const NAMES_SHOWN = 50;
const EXCERPT_CHARS = 140;

const channelIds = z.array(z.uuid()).min(1).max(20).describe("Channel ids from list_channels.");
const text = z.string().min(1).max(100_000).describe("The post's text.");
const at = z
  .string()
  .min(10)
  .max(32)
  .describe("Local wall time like 2026-03-05T09:30, read in the zone given or the workspace's.");
const zone = z.string().min(1).max(64).optional().describe("An IANA time zone such as Europe/Paris.");
const mediaIds = z
  .array(z.uuid())
  .max(10)
  .optional()
  .describe("Media ids from find_media or create_upload_link.");

const postsPath = (workspace: string) => `/api/v1/workspaces/${workspace}/posts`;
const lower = (id: string) => id.toLowerCase();

interface Draftable {
  readonly channel_ids: string[];
  readonly text: string;
  readonly media_ids?: string[] | undefined;
}

// The kind of post follows the files attached, read from their recorded types. A tool that writes asks for the right
// it attaches under, which a key that may only draft holds; checking a post asks only to view.
async function postTypeOf(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  media: readonly string[],
  permission: "library.view" | "library.edit",
): Promise<string> {
  if (media.length === 0) return "text";
  const types = await call.scoped(key, workspace, { write: false, permission }, async (tx) => {
    const found = await tx.query<{ mime: string | null }>(
      "SELECT mime FROM app.media_assets WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND state <> 'deleted'",
      [workspace, media],
    );
    return found.rows.map((row) => row.mime ?? "");
  });
  if (types.length !== new Set(media).size) throw notFound();
  if (types.every((mime) => mime.startsWith("image/"))) return types.length === 1 ? "image" : "multi_image";
  if (types.length === 1 && types[0]?.startsWith("video/")) return "video";
  throw new ToolFailure(
    "validation_failed",
    "media_ids must be one video, or one or more images.",
    "Attach images only, or a single video.",
  );
}

async function draftOf(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  input: Draftable,
  permission: "library.view" | "library.edit" = "library.edit",
) {
  const media = [...new Set((input.media_ids ?? []).map(lower))];
  const kind = await postTypeOf(call, key, workspace, media, permission);
  return {
    draft: {
      variants: [...new Set(input.channel_ids.map(lower))].map((channel) => ({
        channel_id: channel,
        locale: null,
        post_type: kind,
        text: input.text,
        parts: [],
        settings: {},
        media: media.map((id) => ({ media_id: id, alt_text: null, crop: null })),
      })),
    },
  };
}

const fingerprint = (...parts: unknown[]): string =>
  `fb:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;

const TO_OUTCOME: Readonly<Record<string, Outcome>> = {
  scheduled: "scheduled",
  needs_approval: "waiting_for_approval",
  resumed: "scheduled",
};
const outcomeOfRoute = (answer: Record<string, unknown>): Outcome =>
  TO_OUTCOME[String(answer.outcome)] ?? "scheduled";

interface Target extends OutcomeTarget {
  record: Record<string, unknown>;
}

// A send counts as published only when the ledger holds a read-back of it; a receipt alone is not enough.
function targetsOf(post: Record<string, unknown>): Target[] {
  const list = Array.isArray(post.targets) ? post.targets.map(asRecord) : [];
  return list.map((target) => {
    const operation = asRecord(target.operation);
    const evidence = Array.isArray(target.evidence) ? target.evidence.map(asRecord) : [];
    const state = typeof operation.state === "string" ? operation.state : String(target.schedule_state);
    return {
      state,
      verified: state === "published" && evidence.some((entry) => entry.level === "read_back"),
      record: target,
    };
  });
}

const statusOutcome = (post: Record<string, unknown>) => outcomeOfPost(String(post.status), targetsOf(post));

async function labelsAndCampaign(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  names: { labels?: string[] | undefined; campaign?: string | undefined },
) {
  if (!names.labels?.length && names.campaign === undefined) return { labelIds: [], campaignId: null };
  return call.scoped(key, workspace, { write: false, permission: "posts.view" }, async (tx) => {
    const labels = await tx.query<{ id: string; name: string }>(
      "SELECT id, name FROM app.labels WHERE workspace_id = $1 ORDER BY lower(name)",
      [workspace],
    );
    const labelIds = (names.labels ?? []).map((wanted) => {
      const found = labels.rows.find((row) => row.name.toLowerCase() === wanted.toLowerCase());
      if (!found) {
        const valid = labels.rows
          .slice(0, NAMES_SHOWN)
          .map((row) => row.name)
          .join(", ");
        throw new ToolFailure(
          "unknown_label",
          `There is no label named "${wanted}". Valid labels: ${valid || "none yet"}.`,
          "Use one of the valid labels, or leave labels out.",
        );
      }
      return found.id;
    });
    if (names.campaign === undefined) return { labelIds, campaignId: null };
    const campaigns = await tx.query<{ id: string; name: string }>(
      "SELECT id, name FROM app.campaigns WHERE workspace_id = $1 AND archived_at IS NULL ORDER BY lower(name)",
      [workspace],
    );
    const wanted = names.campaign.toLowerCase();
    const found = campaigns.rows.find((row) => row.name.toLowerCase() === wanted);
    if (!found) {
      const valid = campaigns.rows
        .slice(0, NAMES_SHOWN)
        .map((row) => row.name)
        .join(", ");
      throw new ToolFailure(
        "unknown_campaign",
        `There is no campaign named "${names.campaign}". Valid campaigns: ${valid || "none yet"}.`,
        "Use one of the valid campaigns, or leave campaign out.",
      );
    }
    return { labelIds, campaignId: found.id };
  });
}

async function attach(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  post: string,
  names: { labelIds: string[]; campaignId: string | null },
) {
  if (names.labelIds.length === 0 && names.campaignId === null) return;
  await call.scoped(key, workspace, { write: true, permission: "posts.edit" }, async (tx) => {
    if (names.labelIds.length > 0) await tx.query(SET_LABELS, [workspace, post, names.labelIds]);
    if (names.campaignId !== null) await tx.query(SET_CAMPAIGN, [workspace, post, names.campaignId]);
  });
}

function created(answer: RouteAnswer): { post_id: string } {
  const data = dataOf(answer);
  return { post_id: String(data.id) };
}

const draftInput = {
  workspace_id: workspaceId,
  idempotency_key: idempotencyKey,
  channel_ids: channelIds,
  text,
  media_ids: mediaIds,
  labels: z.array(z.string().min(1).max(60)).max(MAX_LABELS).optional().describe("Names of existing labels."),
  campaign: z.string().min(1).max(80).optional().describe("The name of an existing campaign."),
};

const draftShape = z.strictObject({ ...draftInput, media_urls: mediaUrls, files }).refine(...itemLimit);

const FOLLOW_HINTS = "Do as each item's fix_hint says.";
const NOT_READY = `${FOLLOW_HINTS} Nothing was created.`;

async function draftWith(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  args: z.infer<typeof draftShape>,
  names: { labelIds: string[]; campaignId: string | null },
): Promise<Record<string, unknown>> {
  const items = await importItems(call, key, workspace, args.idempotency_key, wantedOf(args));
  if (items.some((item) => item.state !== "ready")) {
    return { outcome: "refused", reason: "media_not_ready", items, next_step: NOT_READY };
  }
  const media_ids = [...(args.media_ids ?? []), ...items.flatMap((item) => item.media_id ?? [])];
  const answer = await call.rest(key, {
    method: "POST",
    path: postsPath(workspace),
    body: await draftOf(call, key, workspace, { ...args, media_ids }),
    idempotencyKey: args.idempotency_key,
  });
  const post = created(answer);
  await attach(call, key, workspace, post.post_id, names);
  return {
    post_id: post.post_id,
    outcome: "drafted",
    next_step: "Use schedule_post with this post_id to give it a time.",
  };
}

const createDraft = tool({
  name: "create_draft",
  openWorld: true,
  fileParams: ["files"],
  title: "Create a draft",
  description:
    "Creates a draft post for one or more channels, with optional media (media_ids, media_urls to import, or files from the chat, at most 4 of the last two), existing labels and an existing campaign by name. A path on the person's computer never works: upload such a file with create_upload_link or `shoutory-cli media upload`, then pass its media id. The draft is not scheduled. Send the same idempotency_key to repeat a call safely. Use schedule_post next to give it a time. Not for publishing at once and not for editing a post (use update_post).",
  scope: "drafts:create",
  kind: "create",
  input: draftShape,
  output: z.object({
    post_id: z.string().optional(),
    outcome: z.enum(["drafted", "refused"]),
    reason: z.literal("media_not_ready").optional(),
    items: itemsOutput,
    deduplicated: z.boolean().optional(),
    next_step: z.string(),
  }),
  run: async (args, call) => {
    const workspace = lower(args.workspace_id);
    const key = await call.keyFor(workspace);
    call.need(key, "drafts:create");
    const names = await labelsAndCampaign(call, key, workspace, args);
    const content = fingerprint(
      "create_draft",
      args.channel_ids.map(lower).sort(),
      args.text,
      args.media_ids ?? [],
      args.labels ?? [],
      args.campaign ?? null,
      ...wantedOf(args).map((one) => [one.identity, one.tags]),
    );
    return call.once(
      key,
      workspace,
      { name: content, input: content, callKey: args.idempotency_key, fallback: true },
      () => draftWith(call, key, workspace, args, names),
    );
  },
});

const outcomes = z.enum(OUTCOMES);

const nextFree = z
  .literal("next_free")
  .describe("Takes the next free slot of the workspace queue that holds the post's channels, instead of at.");

const scheduleInput = {
  workspace_id: workspaceId,
  idempotency_key: idempotencyKey,
  post_id: postId,
  at: at.optional(),
  timezone: zone,
  slot: nextFree.optional(),
  require_approval: z
    .boolean()
    .optional()
    .describe(
      "Sends the post for approval even where it could go out without one, when the person asked for it.",
    ),
};

const oneTime = (value: { at?: string | undefined; slot?: string | undefined }): boolean =>
  (value.at === undefined) !== (value.slot === undefined);

async function scheduleVia(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  post: string,
  when: { local_due: string; due_tz?: string | undefined; require_approval: boolean },
  idem: string,
): Promise<{ warnings: LinkWarning[] }> {
  const answer = await call.rest(key, {
    method: "POST",
    path: `${postsPath(workspace)}/${lower(post)}/schedule`,
    body: {
      local_due: when.local_due,
      ...(when.due_tz === undefined ? {} : { due_tz: when.due_tz }),
      ...(when.require_approval ? { require_approval: true } : {}),
    },
    idempotencyKey: idem,
  });
  const data = dataOf(answer);
  return { warnings: (data.warnings ?? []) as LinkWarning[] };
}

const warningsOutput = z
  .array(z.object({ reason: z.string(), variant: z.string(), count: z.number() }))
  .optional();

// A scheduling answer carries the warnings of the route, so an agent learns a post goes out with its long links.
const withWarnings = <T extends object>(answer: T, warnings: readonly LinkWarning[]) =>
  warnings.length === 0 ? answer : { ...answer, warnings };

// What a write answers is the post as it stands now, so a repeat of an old call never states an old outcome.
async function standing(call: Call, key: ResolvedKey, workspace: string, post: string) {
  const current = dataOf(
    await call.rest(key, { method: "GET", path: `${postsPath(workspace)}/${lower(post)}` }),
  );
  return { post_id: lower(post), ...statusOutcome(current) };
}

// What is left of the agent's daily limit, so it can plan the rest of its day; a key that cannot read it gets none.
async function dailyCap(call: Call, key: ResolvedKey, workspace: string) {
  const answer = await call.rest(key, {
    method: "GET",
    path: `/api/v1/workspaces/${workspace}/agent-budget`,
  });
  if (answer.status !== 200) return {};
  const data = dataOf(answer);
  return {
    daily_post_cap: Number(data.daily_post_cap),
    posts_left_today: Number(data.posts_left_today),
    daily_cap_resets_at: String(data.resets_at),
  };
}

const capOutput = {
  daily_post_cap: z.number().optional(),
  posts_left_today: z.number().optional(),
  daily_cap_resets_at: z.string().optional(),
};

// The slot is claimed once for a call key: a repeat of the key answers the first answer and claims nothing.
async function scheduleInSlot(call: Call, key: ResolvedKey, workspace: string, args: SlotCall) {
  const asked = args.require_approval === true;
  const input = JSON.stringify(["next_free", lower(args.post_id), ...(asked ? ["require_approval"] : [])]);
  return call.once(
    key,
    workspace,
    { name: `slot:${args.idempotency_key}`, input, callKey: args.idempotency_key, fallback: false },
    async () => {
      const current = dataOf(
        await call.rest(key, { method: "GET", path: `${postsPath(workspace)}/${lower(args.post_id)}` }),
      );
      const channels = [
        ...new Set(targetsOf(current).map((target) => lower(String(target.record.channel_id)))),
      ];
      const { tz, warnings } = await claimNextFree(call, key, workspace, {
        id: lower(args.post_id),
        channels,
        requireApproval: asked,
      });
      return withWarnings({ ...(await standing(call, key, workspace, args.post_id)), due_tz: tz }, warnings);
    },
  );
}

interface SlotCall {
  readonly post_id: string;
  readonly idempotency_key: string;
  readonly require_approval?: boolean | undefined;
}

const schedulePost = tool({
  name: "schedule_post",
  openWorld: true,
  title: "Schedule a post",
  description:
    "Gives a draft its publish time: either at (a local wall time) or slot next_free, the next free slot of the workspace queue that holds the post's channels, whose time zone the answer names. The answer says scheduled, or waiting_for_approval when the workspace's approval policy covers it, in which case an approver decides in Shoutory. Use it after create_draft. Not for creating a post, and not for sending at once: the time must be in the future.",
  scope: "posts:schedule",
  kind: "write",
  input: z.strictObject(scheduleInput).refine(oneTime, "Give exactly one of at and slot."),
  output: z.object({
    post_id: z.string(),
    outcome: outcomes,
    next_step: z.string(),
    due_tz: z.string().optional(),
    warnings: warningsOutput,
    ...capOutput,
  }),
  run: async (args, call) => {
    const workspace = lower(args.workspace_id);
    const key = await call.keyFor(workspace);
    call.need(key, "posts:schedule");
    if (args.at === undefined) {
      const placed = await scheduleInSlot(call, key, workspace, args);
      return { ...placed, ...(await dailyCap(call, key, workspace)) };
    }
    const when = {
      local_due: args.at,
      due_tz: args.timezone,
      require_approval: args.require_approval === true,
    };
    const { warnings } = await scheduleVia(call, key, workspace, args.post_id, when, args.idempotency_key);
    const standingNow = withWarnings(await standing(call, key, workspace, args.post_id), warnings);
    return { ...standingNow, ...(await dailyCap(call, key, workspace)) };
  },
});

const getPostStatus = tool({
  name: "get_post_status",
  title: "Get a post's status",
  description:
    "Reads where one post stands: draft, scheduled, waiting for approval, published, unknown or in need of a person. It says published only when Shoutory has read the post back from the network. Use it to follow up after scheduling. Not for changing a post, and not for finding posts (use list_posts or search).",
  scope: "posts:read",
  kind: "read",
  input: z.strictObject({ workspace_id: workspaceId, post_id: postId }),
  output: z.object({
    post_id: z.string(),
    status: z.string(),
    outcome: outcomes,
    next_step: z.string(),
    targets: z.array(z.object({ channel_id: z.string(), state: z.string() }).loose()),
    activity: activitySchema,
  }),
  run: async (args, call) => {
    const workspace = lower(args.workspace_id);
    const key = await call.keyFor(workspace);
    call.need(key, "posts:read");
    const post = dataOf(
      await call.rest(key, {
        method: "GET",
        path: `${postsPath(workspace)}/${lower(args.post_id)}`,
      }),
    );
    return {
      post_id: String(post.id),
      status: String(post.status),
      ...statusOutcome(post),
      version_id: post.current_version_id,
      activity: activitySchema.parse(post.activity),
      targets: targetsOf(post).map((target) => ({
        channel_id: String(target.record.channel_id),
        state: target.state,
        due_at: target.record.due_at,
        due_tz: target.record.due_tz,
        local_due: target.record.local_due,
        hold_reason: target.record.hold_reason ?? null,
      })),
    };
  },
});

const listPosts = tool({
  name: "list_posts",
  title: "List posts",
  description:
    "Lists the workspace's posts, newest change first, with their status and a short excerpt. Filter by status, by text, or by changed_since to see only what moved after an instant. Use it to find a post's id. Not for the full text of a post (use fetch or get_post_status).",
  scope: "posts:read",
  kind: "read",
  input: z.strictObject({
    workspace_id: workspaceId,
    status: z
      .enum([
        "draft",
        "in_review",
        "changes_requested",
        "approved",
        "scheduled",
        "publishing",
        "published",
        "partially_published",
        "needs_attention",
        "failed",
        "missed",
        "archived",
      ])
      .optional(),
    q: z.string().trim().min(1).max(64).optional(),
    changed_since: z.iso.datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(50).default(20),
    cursor: z.string().min(1).max(512).optional(),
  }),
  output: z.object({
    posts: z.array(z.object({ id: z.string(), status: z.string() }).loose()),
    count: z.number(),
    next_cursor: z.string().optional(),
    next_step: z.string(),
  }),
  run: async (args, call) => {
    const workspace = lower(args.workspace_id);
    const key = await call.keyFor(workspace);
    call.need(key, "posts:read");
    const page = pageOf(
      await call.rest(key, {
        method: "GET",
        path: postsPath(workspace),
        query: {
          limit: String(args.limit),
          ...(args.status === undefined ? {} : { status: args.status }),
          ...(args.q === undefined ? {} : { q: args.q }),
          ...(args.changed_since === undefined ? {} : { changed_since: args.changed_since }),
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
        },
      }),
    );
    const posts = page.rows.map((row) => ({
      id: String(row.id),
      status: String(row.status),
      excerpt: typeof row.excerpt === "string" ? row.excerpt.slice(0, EXCERPT_CHARS) : null,
      updated_at: row.updated_at,
      channels: Array.isArray(row.targets) ? row.targets.map((target) => asRecord(target).channel_id) : [],
    }));
    return {
      posts,
      count: posts.length,
      ...(page.next === null ? {} : { next_cursor: page.next }),
      next_step:
        posts.length === 0
          ? "No post matched. Widen the filter, or create one with create_draft."
          : "Use get_post_status with a post's id for how it stands.",
    };
  },
});

const validatePost = tool({
  name: "validate_post",
  title: "Check a post against channel limits",
  description:
    "Checks text and media against each channel's rules (length, media, formats) and lists every problem with a fix, without saving anything. Use it before create_draft when a channel's limit is in doubt. Not for creating a post.",
  scope: "posts:read",
  kind: "read",
  input: z.strictObject({ workspace_id: workspaceId, channel_ids: channelIds, text, media_ids: mediaIds }),
  output: z.object({
    valid: z.boolean(),
    channels: z.array(
      z.object({
        channel_id: z.string(),
        valid: z.boolean(),
        issues: z.array(z.object({ code: z.string(), fix_hint: z.string() }).loose()),
      }),
    ),
    next_step: z.string(),
  }),
  run: async (args, call) => {
    const workspace = lower(args.workspace_id);
    const key = await call.keyFor(workspace);
    call.need(key, "posts:read");
    const body = await draftOf(call, key, workspace, args, "library.view");
    const verdict = dataOf(
      await call.rest(key, { method: "POST", path: `${postsPath(workspace)}/validate`, body }),
    );
    const valid = verdict.valid === true;
    return {
      valid,
      channels: verdict.channels,
      next_step: valid
        ? "Every channel accepts it. Use create_draft."
        : "Fix what each issue's fix_hint says, then check again.",
    };
  },
});

const resumePostParts = tool({
  name: "resume_post_parts",
  openWorld: true,
  title: "Resume the parts that did not go out",
  description:
    "Sends only the parts of a post that did not go out on one channel (the later posts of a thread, or its first comment), and never sends a part that already published. Use it when get_post_status says some parts need a person. Not for a post that was never sent, and not for editing: use schedule_post for that.",
  scope: "posts:schedule",
  kind: "write",
  input: z.strictObject({
    workspace_id: workspaceId,
    idempotency_key: idempotencyKey,
    post_id: postId,
    channel_id: z.uuid(),
  }),
  output: z.object({ post_id: z.string(), outcome: outcomes, next_step: z.string() }),
  run: async (args, call) => {
    const workspace = lower(args.workspace_id);
    const key = await call.keyFor(workspace);
    call.need(key, "posts:schedule");
    const answer = await call.rest(key, {
      method: "POST",
      path: `${postsPath(workspace)}/${lower(args.post_id)}/resume`,
      body: { channel_id: lower(args.channel_id) },
      idempotencyKey: args.idempotency_key,
    });
    dataOf(answer);
    return standing(call, key, workspace, args.post_id);
  },
});

const revision = z
  .strictObject({
    workspace_id: workspaceId,
    idempotency_key: idempotencyKey,
    post_id: postId,
    version_id: z.uuid(),
    text,
    media_ids: mediaIds,
    media_urls: mediaUrls,
    files,
  })
  .refine(...itemLimit);
type Revision = z.infer<typeof revision>;

const recordsOf = (value: unknown) => (Array.isArray(value) ? value.map(asRecord) : []);

// The variants as they stand with the new text. New media replaces each variant's own; a file that stays on a variant
// keeps its description and crop there.
function revised(
  current: Record<string, unknown>,
  text: string,
  replaced: { ids: string[]; postType: string } | undefined,
) {
  return recordsOf(current.variants).map((variant) => {
    const had = recordsOf(variant.media).map((medium) => ({
      media_id: medium.media_id,
      alt_text: medium.alt_text,
      crop: medium.crop,
    }));
    const kept = new Map(had.map((medium) => [medium.media_id, medium]));
    return {
      channel_id: variant.channel_id,
      locale: variant.locale,
      post_type: replaced?.postType ?? variant.post_type,
      text,
      parts: variant.parts,
      settings: variant.settings,
      media: replaced
        ? replaced.ids.map((id) => kept.get(id) ?? { media_id: id, alt_text: null, crop: null })
        : had,
    };
  });
}

async function revise(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  args: Revision,
): Promise<Record<string, unknown>> {
  const path = `${postsPath(workspace)}/${lower(args.post_id)}`;
  const current = dataOf(await call.rest(key, { method: "GET", path }));
  const items = await importItems(call, key, workspace, args.idempotency_key, wantedOf(args));
  if (items.some((item) => item.state !== "ready")) {
    return {
      post_id: args.post_id,
      outcome: "refused",
      reason: "media_not_ready",
      items,
      next_step: `${FOLLOW_HINTS} Nothing was changed.`,
    };
  }
  let replaced: { ids: string[]; postType: string } | undefined;
  if (args.media_ids || items.length > 0) {
    const added = [...(args.media_ids ?? []), ...items.flatMap((item) => item.media_id ?? [])];
    const ids = [...new Set(added.map(lower))];
    replaced = { ids, postType: await postTypeOf(call, key, workspace, ids, "library.edit") };
  }
  const saved = dataOf(
    await call.rest(key, {
      method: "PATCH",
      path,
      body: { draft: { variants: revised(current, args.text, replaced) } },
      ifMatch: `"${lower(args.version_id)}"`,
      idempotencyKey: args.idempotency_key,
    }),
  );
  return {
    ...(await standing(call, key, workspace, args.post_id)),
    version_id: String(saved.version_id),
    ...(await dailyCap(call, key, workspace)),
  };
}

const updatePost = tool({
  name: "update_post",
  openWorld: true,
  fileParams: ["files"],
  title: "Edit a draft's text and media",
  description:
    "Replaces the text of a draft or scheduled post's variants and, when media_ids, media_urls or files are given, the media on every variant (at most 4 addresses and files). Send the version_id from get_post_status; a stale version is refused so no one's newer edit is overwritten. Use it to fix wording or swap media. A path on the person's computer never works: upload such a file with create_upload_link or `shoutory-cli media upload`, then pass its media id. Not for a post that is already published, and not for changing its time (use schedule_post).",
  scope: "drafts:create",
  kind: "write",
  input: revision,
  output: z.object({
    post_id: z.string(),
    version_id: z.string().optional(),
    outcome: outcomes,
    reason: z.string().optional(),
    items: itemsOutput,
    next_step: z.string(),
    ...capOutput,
  }),
  run: async (args, call) => {
    const workspace = lower(args.workspace_id);
    const key = await call.keyFor(workspace);
    call.need(key, "drafts:create");
    const spec = {
      name: fingerprint("update_post", workspace, args.idempotency_key),
      input: fingerprint(
        lower(args.post_id),
        lower(args.version_id),
        args.text,
        args.media_ids ?? null,
        wantedOf(args).map((one) => [one.identity, one.tags]),
      ),
      callKey: args.idempotency_key,
      fallback: false,
      keep: (made: Record<string, unknown>) => typeof made.version_id === "string",
    };
    return call.once(key, workspace, spec, () => revise(call, key, workspace, args));
  },
});

const unschedulePost = tool({
  name: "unschedule_post",
  title: "Take a post off the schedule",
  description:
    "Takes a scheduled post back to a draft so it will not go out at its time. Use it when the person changes their mind before the time. Not for a post that is already sending or published, and not for deleting a post.",
  scope: "posts:schedule",
  kind: "write",
  input: z.strictObject({ workspace_id: workspaceId, idempotency_key: idempotencyKey, post_id: postId }),
  output: z.object({ post_id: z.string(), outcome: outcomes, next_step: z.string() }),
  run: async (args, call) => {
    const workspace = lower(args.workspace_id);
    const key = await call.keyFor(workspace);
    call.need(key, "posts:schedule");
    dataOf(
      await call.rest(key, {
        method: "POST",
        path: `${postsPath(workspace)}/${lower(args.post_id)}/unschedule`,
        body: {},
        idempotencyKey: args.idempotency_key,
      }),
    );
    return standing(call, key, workspace, args.post_id);
  },
});

// Runs `work` for every item with at most `width` running at once. `work` never throws, so every item ends before
// this returns and nothing runs after the caller has its answer.
async function inParallel<T>(
  items: readonly T[],
  width: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await work(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
}

const row = z
  .strictObject({
    channel_ids: channelIds,
    text,
    at: at.optional(),
    timezone: zone,
    slot: nextFree.optional(),
    labels: z.array(z.string().min(1).max(100)).max(MAX_LABELS).optional().describe("Existing label names."),
    campaign: z.string().min(1).max(200).optional().describe("An existing campaign's name."),
  })
  .refine((entry) => entry.at === undefined || entry.slot === undefined, "Give at or slot, not both.");
type Row = z.infer<typeof row>;

interface Prepared {
  refused?: string;
  when?: { local_due: string; due_tz?: string | undefined };
  labelIds: string[];
  campaignId: string | null;
}

const NO_CELLS = {
  local_date: "",
  local_time: "",
  time_zone: "",
  fold: "",
  media_ids: "",
  link: "",
  title: "",
  alt_text: "",
  first_comment: "",
  media_urls: "",
} as const;

function cellsOf(entry: Row): Cells {
  const written = entry.at ?? "";
  return {
    ...NO_CELLS,
    channels: [...new Set(entry.channel_ids.map(lower))].join(";"),
    text: entry.text,
    labels: (entry.labels ?? []).join(";"),
    campaign: entry.campaign ?? "",
    local_date: written.slice(0, 10),
    local_time: written.slice(11, 16),
    time_zone: entry.timezone ?? "",
  };
}

// Every row is read against the workspace by the import rules; a row that asks for the next free slot must have a
// queue that holds its channels, and takes its slot only when its post exists.
async function prepare(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  entries: readonly Row[],
): Promise<Prepared[]> {
  const cells = entries.map(cellsOf);
  const none = { labelIds: [], campaignId: null };
  const { checked, queues } = await call.scoped(
    key,
    workspace,
    { write: false, permission: "posts.view" },
    async (tx) => ({
      checked: await checkCells(
        tx,
        workspace,
        cells,
        cells.map((one) => (one.local_date === "" && one.local_time === "" ? "skip" : "check")),
        { providers: call.deps.providers, now: call.deps.now, workspaceZone: await zoneOf(tx, workspace) },
      ),
      queues: await Promise.all(
        entries.map((entry) =>
          entry.slot === undefined
            ? undefined
            : queueFor(tx, workspace, [...new Set(entry.channel_ids.map(lower))]).catch(
                (error: unknown) => error,
              ),
        ),
      ),
    }),
  );
  return entries.map((entry, rowNo): Prepared => {
    const missing = queues[rowNo];
    if (missing instanceof ToolFailure) return { ...none, refused: reasonOf(missing) };
    if (missing instanceof Error) throw missing;
    const one = checked[rowNo] as (typeof checked)[number];
    const issue = one.issues[0];
    if (issue !== undefined || one.item === null)
      return {
        ...none,
        refused: `${issue?.reason ?? "not_importable"}: fix the ${issue?.column ?? "row"} of this row`,
      };
    const when = entry.at === undefined ? undefined : { local_due: entry.at, due_tz: entry.timezone };
    return { labelIds: one.item.label_ids, campaignId: one.item.campaign_id, ...(when ? { when } : {}) };
  });
}

interface RowResult extends Record<string, unknown> {
  outcome: Outcome;
  reason?: string;
  post_id?: string;
}

const refusedRow = (reason: string): RowResult => ({ outcome: "refused", reason });

const reasonOf = (error: ToolFailure) => `${error.code}: ${error.message}`;

// A slot that cannot be given leaves the row's post as a draft, with the reason.
async function placeInSlot(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  post_id: string,
  rowIn: Row,
): Promise<RowResult> {
  try {
    const { tz, warnings } = await claimNextFree(call, key, workspace, {
      id: post_id,
      channels: [...new Set(rowIn.channel_ids.map(lower))],
    });
    const now = await standing(call, key, workspace, post_id);
    return withWarnings({ outcome: now.outcome, post_id, due_tz: tz }, warnings);
  } catch (error) {
    if (error instanceof ToolFailure && error.code === "no_queue_slots")
      return { outcome: "drafted", post_id, reason: reasonOf(error) };
    throw error;
  }
}

// A row the server will not take is answered as a refusal with its reason; a limit or an outage stops the whole call.
async function oneRow(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  rowIn: Row,
  ready: Prepared,
  idem: string,
): Promise<RowResult> {
  if (ready.refused !== undefined) return refusedRow(ready.refused);
  const body = await draftOf(call, key, workspace, rowIn);
  try {
    const answer = await call.rest(key, {
      method: "POST",
      path: postsPath(workspace),
      body,
      idempotencyKey: `${idem}:create`,
    });
    const failed = failureOf(answer);
    if (failed) return refusedRow(reasonOf(failed));
    const { post_id } = created(answer);
    await attach(call, key, workspace, post_id, ready);
    if (rowIn.slot !== undefined) return placeInSlot(call, key, workspace, post_id, rowIn);
    if (ready.when === undefined) return { outcome: "drafted", post_id };
    const scheduled = await call.rest(key, {
      method: "POST",
      path: `${postsPath(workspace)}/${post_id}/schedule`,
      body: {
        local_due: ready.when.local_due,
        ...(ready.when.due_tz === undefined ? {} : { due_tz: ready.when.due_tz }),
      },
      idempotencyKey: `${idem}:schedule`,
    });
    const refused = failureOf(scheduled);
    if (refused) return { outcome: "drafted", post_id, reason: reasonOf(refused) };
    const data = dataOf(scheduled);
    return withWarnings({ outcome: outcomeOfRoute(data), post_id }, (data.warnings ?? []) as LinkWarning[]);
  } catch (error) {
    if (
      error instanceof ToolFailure &&
      (error.code === "not_found" || error.code === "validation_failed" || error.code === "unprocessable")
    )
      return refusedRow(reasonOf(error));
    throw error;
  }
}

const contentOf = (entry: Row): string =>
  fingerprint(
    "create_posts",
    entry.channel_ids.map(lower).sort(),
    entry.text,
    entry.at ?? null,
    entry.timezone ?? null,
    entry.slot ?? null,
    (entry.labels ?? []).map((name) => name.toLowerCase()).sort(),
    entry.campaign?.toLowerCase() ?? null,
  );

// Every row ends before this returns; a failure that is not a row's own is thrown after all rows have settled.
async function settleRows(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  callKey: string,
  named: readonly { entry: Row; content: string }[],
  unique: readonly number[],
): Promise<Map<number, Record<string, unknown>>> {
  const done = new Map<number, Record<string, unknown>>();
  const failures: unknown[] = [];
  const readyRows = await prepare(
    call,
    key,
    workspace,
    unique.map((index) => (named[index] as (typeof named)[number]).entry),
  );
  await inParallel(unique, ROW_WORKERS, async (index) => {
    const { entry, content } = named[index] as (typeof named)[number];
    const ready = readyRows[unique.indexOf(index)] as Prepared;
    try {
      done.set(
        index,
        await call.once(key, workspace, { name: content, input: content, callKey, fallback: true }, () =>
          oneRow(call, key, workspace, entry, ready, `${callKey}:${index}`),
        ),
      );
    } catch (error) {
      failures.push(error);
    }
  });
  if (failures.length > 0) throw failures[0];
  return done;
}

const createPosts = tool({
  name: "create_posts",
  openWorld: true,
  title: "Create many posts",
  description:
    "Creates up to 50 posts in one call; each row has channel_ids and text, optional labels and campaign by name, and either an at time or slot next_free to schedule it (next_free gives each row its own slot of the queue that holds its channels). Valid rows are saved and invalid ones are refused with a reason, and the answer says which, so the result can be partial. Send the same idempotency_key to repeat a call safely. Not for more than 50 rows, and not for editing posts.",
  scope: "drafts:create",
  kind: "write",
  input: z.strictObject({
    workspace_id: workspaceId,
    idempotency_key: idempotencyKey,
    rows: z.array(row).min(1).max(MAX_ROWS),
  }),
  output: z.object({
    rows: z.array(z.object({ index: z.number(), outcome: z.string() }).loose()),
    partial: z.boolean(),
    next_step: z.string(),
  }),
  run: async (args, call) => {
    const workspace = lower(args.workspace_id);
    const key = await call.keyFor(workspace);
    call.need(key, "drafts:create");
    if (args.rows.some((entry) => entry.at !== undefined || entry.slot !== undefined))
      call.need(key, "posts:schedule");
    const named = args.rows.map((entry) => ({ entry, content: contentOf(entry) }));
    // A row that repeats an earlier row of this call is answered with that row's result and never made twice.
    const firstOf = new Map<string, number>();
    for (const [index, { content }] of named.entries())
      if (!firstOf.has(content)) firstOf.set(content, index);
    const unique = named.flatMap((row, index) => (firstOf.get(row.content) === index ? [index] : []));
    const done = await settleRows(call, key, workspace, args.idempotency_key, named, unique);
    const results: Record<string, unknown>[] = named.map(({ content }, index) => {
      const first = firstOf.get(content) as number;
      const result = done.get(first) as Record<string, unknown>;
      return { index, ...result, ...(first === index ? {} : { deduplicated: true }) };
    });
    const partial = results.some((entry) => entry.outcome === "refused");
    return {
      rows: results,
      partial,
      next_step: partial
        ? "Fix the refused rows from their reasons and send only those again."
        : "Use get_post_status or list_posts to follow the posts.",
    };
  },
});

export const POST_TOOLS: readonly ToolDef[] = [
  createDraft,
  schedulePost,
  getPostStatus,
  listPosts,
  validatePost,
  resumePostParts,
  updatePost,
  unschedulePost,
  createPosts,
];
