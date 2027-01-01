import { z } from "zod";
import { cardSchema, draftSchema, targetOf } from "../content/document.js";
import { AI_LEVELS } from "../provenance.js";

// What an approver sees of a request and what the routes answer to a decision. The database function reads the
// request; this file turns the frozen snapshot into what will publish and holds the one schema of every answer.

const NOTE_MAX = 2000;
const note = z.string().trim().max(NOTE_MAX);

/** A decision before it is sent: changing or refusing needs a reason the author can read. */
export const decideInput = z
  .strictObject({ decision: z.enum(["approve", "request_changes", "reject"]), note: note.optional() })
  .refine((body) => body.decision === "approve" || (body.note ?? "") !== "", {
    path: ["note"],
    message: "a note is required to request changes or reject",
  });

export const BULK_APPROVE_MAX = 25;
export const bulkInput = z
  .strictObject({
    request_ids: z
      .array(z.uuid().transform((id) => id.toLowerCase()))
      .min(1)
      .max(BULK_APPROVE_MAX),
  })
  .refine((body) => new Set(body.request_ids).size === body.request_ids.length, {
    path: ["request_ids"],
    message: "a request is named once",
  });

const DECIDE_OUTCOMES = ["recorded", "approved", "rejected", "changes_requested", "stale_version"] as const;
export const decideAnswer = z.strictObject({
  outcome: z.enum(DECIDE_OUTCOMES),
  request_state: z.string(),
});
export type DecideAnswer = z.infer<typeof decideAnswer>;

/**
 * What taking an approval back leaves: the request open again, or withdrawn when the post was written by an agent whose
 * key or app grant has ended, so that no one could act on a new review.
 */
export const undoAnswer = z.strictObject({
  request_id: z.string(),
  state: z.enum(["open", "withdrawn"]),
});

/** Why a caller may not decide a request now; the order is the order the decision refuses in. */
export const DECIDE_REASONS = [
  "already_decided",
  "request_not_open",
  "own_post",
  "not_in_step",
  "role_lost",
  "stale",
] as const;
export type DecideReason = (typeof DECIDE_REASONS)[number];

export const bulkAnswer = z.strictObject({
  results: z.array(
    z.strictObject({
      request_id: z.uuid(),
      outcome: z.enum(["recorded", "approved", "refused", "failed", "not_attempted"]),
      reason: z.string().optional(),
    }),
  ),
});
export type BulkAnswer = z.infer<typeof bulkAnswer>;

export interface ViewTarget {
  variant_id: string;
  channel_id: string;
  locale: string | null;
  post_type: string;
  local_due: string | null;
  due_tz: string | null;
  due_at: string | null;
  held?: VariantView["held"];
}
// The times are read as they are now, and a post that went back to draft has none.
function scheduleOf({ local_due, due_tz, due_at }: ViewTarget): VariantView["schedule"] {
  return local_due === null || due_tz === null || due_at === null ? null : { local_due, due_tz, due_at };
}

export interface ChannelFacts {
  display_name: string;
  handle: string | null;
}

export const variantView = z.object({
  variant_id: z.uuid(),
  channel: z.object({ id: z.uuid(), display_name: z.string(), handle: z.string().nullable() }),
  locale: z.string().nullable(),
  post_type: z.string(),
  text: z.string(),
  text_is_draft: z.boolean(),
  parts: z.array(z.object({ kind: z.string(), text: z.string() })),
  settings: z.array(z.object({ key: z.string(), value: z.unknown(), source: z.enum(["set", "default"]) })),
  media: z.array(
    z.object({
      media_id: z.uuid(),
      alt_text: z.string().nullable(),
      crop: z.record(z.string(), z.unknown()).nullable(),
      // The smaller copy this channel is sent, where one is.
      profile: z.string().optional(),
    }),
  ),
  card: cardSchema.optional(),
  schedule: z.object({ local_due: z.string(), due_tz: z.string(), due_at: z.string() }).nullable(),
  // What would keep this target from being sent even once approved.
  // Said to the people who approve only; the portal and share views carry no such field.
  held: z.enum(["held_restore", "held_client", "held_queue_paused", "held_media"]).nullable().optional(),
  // What AI wrote of the text, for the people of the workspace only, like `held`.
  ai_assisted: z.enum(AI_LEVELS).optional(),
});
export type VariantView = z.infer<typeof variantView>;

const resolvedVariant = z.object({
  channel_id: z.string(),
  locale: z.string().nullable(),
  settings: z.record(z.string(), z.unknown()),
  text: z.string().optional(),
  parts: z.array(z.object({ text: z.string() })).optional(),
  fit: z.record(z.string(), z.string()).optional(),
});
const frozenSnapshot = z.object({
  draft: draftSchema,
  resolved: z.object({ variants: z.array(resolvedVariant) }),
});

// A key the draft left out came from the provider's defaults, which the resolved block holds already merged; a key
// the draft holds is shown as set even when its value equals the default.
function settingsOf(
  draft: Record<string, unknown>,
  resolved: Record<string, unknown>,
): VariantView["settings"] {
  const keys = [...new Set([...Object.keys(resolved), ...Object.keys(draft)])].sort();
  return keys.map((key) => ({
    key,
    value: key in resolved ? resolved[key] : draft[key],
    source: key in draft ? "set" : "default",
  }));
}

/**
 * One view per target, in the order of the targets. A target the snapshot does not hold is a defect, so it throws. The AI
 * mark is shown only where the caller says the reader is one of the workspace's own people.
 */
export function buildVariantViews(
  snapshot: unknown,
  targets: readonly ViewTarget[],
  channels: Readonly<Record<string, ChannelFacts>>,
  forTeam = false,
): VariantView[] {
  const frozen = frozenSnapshot.parse(snapshot);
  const drafts = new Map(frozen.draft.variants.map((variant) => [targetOf(variant), variant]));
  const resolved = new Map(frozen.resolved.variants.map((variant) => [targetOf(variant), variant]));
  return targets.map((target) => {
    const key = targetOf(target);
    const draft = drafts.get(key);
    const sent = resolved.get(key);
    const channel = channels[target.channel_id];
    if (!draft || !sent || !channel) throw new Error("the snapshot does not hold this target");
    return {
      variant_id: target.variant_id,
      channel: { id: target.channel_id, display_name: channel.display_name, handle: channel.handle },
      locale: draft.locale,
      post_type: draft.post_type,
      text: sent.text ?? draft.text,
      text_is_draft: (sent.text ?? draft.text) === draft.text,
      parts: draft.parts.map((part, at) => ({ kind: part.kind, text: sent.parts?.[at]?.text ?? part.text })),
      settings: settingsOf(draft.settings, sent.settings),
      media: draft.media.map((medium) => {
        const profile = sent.fit?.[medium.media_id.toLowerCase()];
        return {
          media_id: medium.media_id,
          alt_text: medium.alt_text ?? null,
          crop: medium.crop,
          ...(profile ? { profile } : {}),
        };
      }),
      ...(draft.card ? { card: draft.card } : {}),
      schedule: scheduleOf(target),
      ...(target.held === undefined ? {} : { held: target.held }),
      ...(forTeam && draft.ai_assisted?.level ? { ai_assisted: draft.ai_assisted.level } : {}),
    };
  });
}

const member = z.object({ name: z.string().nullable(), former_member: z.boolean() });
const step = z.object({
  step_no: z.number().int(),
  kind: z.enum(["members", "role", "portal", "owner_or_admin"]),
  role_key: z.string().nullable(),
  role_label: z.string().nullable(),
  min_approvals: z.number().int(),
  approvals: z.number().int(),
  approvers: z.array(member),
  // The clients a portal step asks, by name; empty for whoever may not list the portal's contacts.
  contacts: z.array(z.object({ name: z.string().nullable() })),
  // Whether a working link reaches them; null on every step but the portal step being decided.
  live_grant: z.boolean().nullable(),
});
const decisionRow = z.object({
  step_no: z.number().int(),
  decision: z.enum(["approve", "request_changes", "reject", "comment"]),
  comment: z.string().nullable(),
  decided_at: z.string(),
  name: z.string().nullable(),
  former_member: z.boolean(),
  via: z.string().nullable(),
  client: z.boolean(),
  // The member who copied the link a client decided through.
  handed_by: z.object({ name: z.string().nullable(), former_member: z.boolean() }).nullable(),
});

/** The detail route's answer, read by the request screen. */
export const requestAnswer = z.object({
  request_id: z.uuid(),
  post_id: z.uuid(),
  kind: z.enum(["publish", "edit", "delete", "budget"]),
  state: z.enum([
    "open",
    "approved",
    "changes_requested",
    "withdrawn",
    "invalidated",
    "no_eligible_approver",
  ]),
  closed_reason: z.string().nullable(),
  version_id: z.uuid(),
  version_no: z.number().int(),
  current_step: z.number().int(),
  cycle: z.number().int(),
  created_at: z.string(),
  stale: z.boolean(),
  successor_request_id: z.uuid().nullable(),
  successor_version_no: z.number().int().nullable(),
  steps: z.array(step),
  decisions: z.array(decisionRow),
  can_decide: z.boolean(),
  decide_reason: z.enum(DECIDE_REASONS).nullable(),
  undo_until: z.string().nullable(),
  can_withdraw: z.boolean(),
  lateness_tolerance_minutes: z.number().int(),
  variants: z.array(variantView),
});
export type RequestAnswer = z.infer<typeof requestAnswer>;

/** One row of the inbox. */
export const inboxItem = z.object({
  request_id: z.uuid(),
  post_id: z.uuid(),
  kind: z.enum(["publish", "edit", "delete", "budget"]),
  version_no: z.number().int(),
  current_step: z.number().int(),
  step_count: z.number().int(),
  due_at: z.string().nullable(),
  stale: z.boolean(),
  created_at: z.string(),
  preview: z.string(),
  channels: z.array(z.string()),
  thumb_media_id: z.uuid().nullable(),
  // Present when AI wrote some of any variant.
  ai_assisted: z.literal(true).optional(),
});
export type InboxItem = z.infer<typeof inboxItem>;

export const inboxAnswer = z.object({
  items: z.array(inboxItem),
  next_cursor: z.string().nullable(),
});
export type InboxAnswer = z.infer<typeof inboxAnswer>;

/** The steps the composer names under "Submit for approval". */
export const reviewerSteps = z.array(
  z.object({
    step_no: z.number().int(),
    kind: z.enum(["members", "role", "portal"]),
    min_approvals: z.number().int(),
    role_label: z.string().nullable(),
    names: z.array(z.string()),
  }),
);
export type ReviewerSteps = z.infer<typeof reviewerSteps>;
