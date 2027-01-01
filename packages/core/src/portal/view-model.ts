import { z } from "zod";
import {
  buildVariantViews,
  type ChannelFacts,
  DECIDE_REASONS,
  type VariantView,
} from "../approval/view-model.js";
import { type Anchor, anchorSchema, checkAnchor } from "../comments/anchor.js";
import { type Token, token, tokenize } from "./sanitize.js";
import {
  type MarksByProvider,
  shownExtras,
  shownExtrasShape,
  shownFile,
  shownFiles,
} from "./shown-extras.js";

// What the client page shows of a request and of its comments. A variant is named by its place in the list the page
// holds, so no channel, variant or author id reaches the client; text and comments are tokens, never markup.

const decisionSeen = z.strictObject({
  decision: z.enum(["approve", "request_changes"]),
  comment: z.string().nullable(),
  decided_at: z.string(),
  claimed_name: z.string().nullable(),
});

const portalVariant = z.strictObject({
  ref: z.int().nonnegative(),
  channel: z.strictObject({ display_name: z.string(), handle: z.string().nullable() }),
  locale: z.string().nullable(),
  post_type: z.string(),
  text: z.array(token),
  text_is_draft: z.boolean(),
  parts: z.array(z.strictObject({ kind: z.string(), text: z.array(token) })),
  media: z.array(shownFile),
  ...shownExtrasShape,
  schedule: z.strictObject({ local_due: z.string(), due_tz: z.string(), due_at: z.string() }).nullable(),
  /** Where this channel stands for a client who approved the post; null before that. */
  send: z.enum(["waiting", "on_hold", "being_sent", "not_waiting"]).nullable(),
});
type PortalVariant = z.infer<typeof portalVariant>;

export const portalRequest = z.strictObject({
  request_id: z.uuid(),
  post_id: z.uuid(),
  version_id: z.uuid(),
  version_no: z.int(),
  kind: z.enum(["publish", "edit", "delete"]),
  state: z.string(),
  stale: z.boolean(),
  replaced: z.boolean(),
  can_decide: z.boolean(),
  decide_reason: z.enum(DECIDE_REASONS).nullable(),
  undo_until: z.string().nullable(),
  due_at: z.string().nullable(),
  decisions: z.array(decisionSeen),
  variants: z.array(portalVariant),
  can_hold: z.boolean(),
  held: z.boolean(),
});
type PortalRequest = z.infer<typeof portalRequest>;

/** The definer's answer for one request, before the snapshot is turned into variants. */
export interface PortalViewRow {
  readonly request_id: string;
  readonly post_id: string;
  readonly version_id: string;
  readonly version_no: number;
  readonly kind: PortalRequest["kind"];
  readonly state: string;
  readonly stale: boolean;
  readonly replaced: boolean;
  readonly can_decide: boolean;
  readonly decide_reason: PortalRequest["decide_reason"];
  readonly undo_until: string | null;
  readonly due_at: string | null;
  readonly decisions: PortalRequest["decisions"];
  readonly targets: Parameters<typeof buildVariantViews>[1];
  readonly channels: Readonly<Record<string, ChannelFacts & { readonly provider_id: string }>>;
  readonly snapshot: unknown;
  /** What a hold would answer, by variant id; empty unless the contact approved the request. */
  readonly sends: Readonly<Record<string, HoldAnswer>>;
  readonly can_hold: boolean;
  readonly held: boolean;
  readonly ready_copies?: readonly string[];
}

export type HoldAnswer = "held" | "already_on_hold" | "already_being_sent" | "not_waiting";
const SEND_STATE = {
  held: "waiting",
  already_on_hold: "on_hold",
  already_being_sent: "being_sent",
  not_waiting: "not_waiting",
} as const;

/** The answers of a hold under the numbers the page gives the channels, in that order. */
export function holdChannels(
  views: readonly VariantView[],
  rows: readonly { variant_id: string; answer: string }[],
): { ref: number; answer: string }[] {
  const answers = new Map(rows.map((row) => [row.variant_id, row.answer]));
  return views.flatMap((view, ref) => {
    const answer = answers.get(view.variant_id);
    return answer === undefined ? [] : [{ ref, answer }];
  });
}

const sendState = (answer: HoldAnswer | undefined) => (answer === undefined ? null : SEND_STATE[answer]);

/** The variants of a request in the order the page numbers them: the same list every comment and anchor refers to. */
export const variantsOf = (row: PortalViewRow): VariantView[] =>
  buildVariantViews(row.snapshot, row.targets, row.channels);

/** The channel under this number of the page; nothing for a number the page does not have. */
export const portalChannelId = (row: PortalViewRow, ref: number): string | undefined =>
  variantsOf(row)[ref]?.channel.id;

function portalVariants(
  views: readonly VariantView[],
  row: PortalViewRow,
  providers: MarksByProvider,
): PortalVariant[] {
  return views.map((view, ref) => ({
    ref,
    send: sendState(row.sends[view.variant_id]),
    channel: { display_name: view.channel.display_name, handle: view.channel.handle },
    locale: view.locale,
    post_type: view.post_type,
    text: tokenize(view.text),
    text_is_draft: view.text_is_draft,
    parts: view.parts.map((part) => ({ kind: part.kind, text: tokenize(part.text) })),
    media: shownFiles(view, row.ready_copies),
    ...shownExtras(view, providers[row.channels[view.channel.id]?.provider_id ?? ""]?.manifest),
    schedule: view.schedule,
  }));
}

export function portalRequestAnswer(
  row: PortalViewRow,
  views: readonly VariantView[],
  providers: MarksByProvider,
): PortalRequest {
  return portalRequest.parse({
    request_id: row.request_id,
    post_id: row.post_id,
    version_id: row.version_id,
    version_no: row.version_no,
    kind: row.kind,
    state: row.state,
    stale: row.stale,
    replaced: row.replaced,
    can_decide: row.can_decide,
    decide_reason: row.decide_reason,
    undo_until: row.undo_until,
    due_at: row.due_at,
    decisions: row.decisions,
    variants: portalVariants(views, row, providers),
    can_hold: row.can_hold,
    held: row.held,
  });
}

/** What a client sends to comment on a range: the variant by its number in the page's list. */
export const portalAnchor = z.strictObject({
  variant: z.int().nonnegative(),
  start: anchorSchema.shape.start,
  end: anchorSchema.shape.end,
  quote: anchorSchema.shape.quote,
});
export type PortalAnchor = z.infer<typeof portalAnchor>;

/**
 * The stored anchor for a range the client picked, or null when it names no variant, the variant's text is not the
 * draft (the client read a text that is not the one stored), or the range does not match the text.
 */
export function anchorForRange(views: readonly VariantView[], picked: PortalAnchor): Anchor | null {
  const view = views[picked.variant];
  if (view === undefined || !view.text_is_draft) return null;
  const anchor: Anchor = {
    variant: { channel_id: view.channel.id, locale: view.locale },
    start: picked.start,
    end: picked.end,
    quote: picked.quote,
  };
  return checkAnchor(anchor, view.text) ? anchor : null;
}

const sameChannel = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The anchor as the page holds it, or null when its variant is no longer in the list. */
function portalAnchorOf(views: readonly VariantView[], stored: Anchor): PortalAnchor | null {
  const at = views.findIndex(
    (view) =>
      sameChannel(view.channel.id, stored.variant.channel_id) && view.locale === stored.variant.locale,
  );
  return at < 0 ? null : { variant: at, start: stored.start, end: stored.end, quote: stored.quote };
}

export const portalComment = z.strictObject({
  id: z.uuid(),
  body: z.array(token),
  anchor: portalAnchor.nullable(),
  resolved: z.boolean(),
  created_at: z.string(),
  mine: z.boolean(),
  from_team: z.boolean(),
  /** A member changed the words after they were written. */
  edited: z.boolean(),
});
type PortalComment = z.infer<typeof portalComment>;

/** One row of `portal_comments` as the page shows it. */
export function portalCommentOf(
  row: {
    id: string;
    body: string;
    anchor: Anchor | null;
    resolved: boolean;
    created_at: Date | string;
    mine: boolean;
    from_team: boolean;
    edited: boolean;
  },
  views: readonly VariantView[],
): PortalComment {
  const tokens: Token[] = tokenize(row.body);
  return portalComment.parse({
    id: row.id,
    body: tokens,
    anchor: row.anchor === null ? null : portalAnchorOf(views, row.anchor),
    resolved: row.resolved,
    created_at: new Date(row.created_at).toISOString(),
    mine: row.mine,
    from_team: row.from_team,
    edited: row.edited,
  });
}

/** One card of the waiting list or of the history. */
export const portalListItem = z.strictObject({
  request_id: z.uuid(),
  post_id: z.uuid(),
  version_id: z.uuid(),
  kind: z.enum(["publish", "edit", "delete"]),
  due_at: z.string().nullable(),
  preview: z.string(),
  channels: z.array(z.string()),
  thumb_media_id: z.uuid().nullable(),
  decision: z.enum(["approve", "request_changes"]).nullable(),
  decided_at: z.string().nullable(),
  open_comments: z.number().int().min(0),
  held: z.boolean(),
});

const brandColours = z.strictObject({ primary: z.string(), on_primary: z.string() });

/** What a client page takes of the agency's branding: the name, the colour tokens and whether a logo is served. */
export const brandingView = z.strictObject({
  product_name: z.string().nullable(),
  colours: z.strictObject({ light: brandColours, dark: brandColours }).nullable(),
  has_logo: z.boolean(),
});
export type BrandingView = z.infer<typeof brandingView>;

export const portalShell = z.strictObject({
  contact_name: z.string(),
  workspace_name: z.string(),
  locale: z.enum(["en", "ar"]),
  expires_at: z.string(),
  branding: brandingView,
});
export type PortalShell = z.infer<typeof portalShell>;

/** The contact's name and email as a decision claims them: checked for shape only, nobody verified them. */
export const claimedIdentity = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), { message: "no control characters" }),
  email: z
    .string()
    .trim()
    .min(3)
    .max(320)
    .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, { message: "an email address" })
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), { message: "no control characters" }),
});

// What a client sends to hold an approved post: the note that says why.
export const portalHoldInput = z.strictObject({ note: z.string().trim().min(1).max(2000) });

// What a hold did with each channel of the approved version.
export const portalHoldAnswer = z.strictObject({
  request_id: z.uuid(),
  channels: z.array(
    z.strictObject({
      ref: z.int().nonnegative(),
      answer: z.enum(["held", "already_on_hold", "already_being_sent", "not_waiting"]),
    }),
  ),
});

/**
 * What a client sends to decide: an approval, or changes with the note that says which. A refusal is a word the page
 * never offers, so the route answers it as unprocessable.
 */
export const portalDecideInput = claimedIdentity
  .extend({
    decision: z.enum(["approve", "request_changes", "reject"]),
    note: z.string().trim().max(2000).optional(),
  })
  .refine((body) => body.decision !== "request_changes" || (body.note ?? "") !== "", {
    path: ["note"],
    message: "a note is required to request changes",
  });
