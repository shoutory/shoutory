import { reviewerSteps } from "@shoutory/core/approval/view-model";
import {
  aiAssistedSchema,
  cardSchema,
  type Draft,
  draftSchema,
  lacksFile,
  supportsVariant,
  typeFor,
  type Variant,
} from "@shoutory/core/content";
import { applyDefaults, removeDefaults, type TextDefaults } from "@shoutory/core/content/defaults";
import { hashtagCount } from "@shoutory/core/content/hashtags";
import { renderMentions } from "@shoutory/core/content/mentions";
import { resolveVariables, unresolvedVariables } from "@shoutory/core/content/variables";
import { countingRuleSchema } from "@shoutory/core/counting";
import { mediaSetExcess } from "@shoutory/core/media";
import { measureText } from "@shoutory/core/posts/validate";
import { z } from "zod";
import { ApiError } from "../../http/client";
import { browserKnowsZone } from "../../zones/known-zone";
import { wallClock } from "../../zones/wall-clock";
import { hasEnded, needsDecision } from "../posts/post-facts";
import { type LayerOf, NO_LAYER } from "./channel-layer";

export type PostType = Variant["post_type"];
type Medium = Variant["media"][number];

export const providerSchema = z.object({
  /** The settings that hold the content warning and mark the files as sensitive, where the network has them. */
  warning_setting: z.string().nullable().default(null),
  sensitive_setting: z.string().nullable().default(null),
  id: z.string(),
  display_name: z.string(),
  lifecycle: z.string(),
  capabilities: z.array(z.string()),
  counting: countingRuleSchema,
  limits: z.object({
    text_length: z.number().optional(),
    text_bytes: z.number().optional(),
    media_max_count: z.number().optional(),
    video_max_count: z.number().optional(),
    media_max_count_with_video: z.number().optional(),
    media_max_count_with_animation: z.number().optional(),
    hashtag_max_count: z.number().optional(),
    caption_length: z.number().optional(),
    alt_length: z.number().optional(),
  }),
  follow_up_roles: z.array(z.string()),
  follow_ups_are_messages: z.boolean().default(false),
  settings_in_text_limit: z.array(z.string()).default([]),
  /** The only kinds of file that go out moving; absent where every moving file does. */
  animation_types: z.array(z.string()).optional(),
  edit_settings: z.array(z.string()).default([]),
  settings: z
    .array(
      z.object({
        key: z.string(),
        type: z.string(),
        default: z.unknown(),
        allowed: z.array(z.string()).nullable(),
        max_length: z.number().optional(),
        link: z.boolean().optional(),
      }),
    )
    .default([]),
  /** How the channel writes a mention, with {handle} in it; none when the plain handle is written. */
  mention_syntax: z.string().nullable().default(null),
});
export type Provider = z.infer<typeof providerSchema>;

const detailVariant = z.object({
  channel_id: z.string(),
  locale: z.string().nullable(),
  post_type: z.string(),
  text: z.string(),
  parts: z.array(z.object({ kind: z.string(), text: z.string() })),
  settings: z.record(z.string(), z.unknown()),
  media: z.array(
    z.object({
      position: z.number(),
      media_id: z.string(),
      alt_text: z.string().nullable(),
      crop: z.unknown(),
    }),
  ),
  card: cardSchema.optional(),
  ai_assisted: aiAssistedSchema.optional(),
});

const target = z.object({
  variant_id: z.string(),
  channel_id: z.string(),
  locale: z.string().nullable().default(null),
  schedule_state: z.string(),
  published_at: z.string().nullable(),
  due_at: z.string().nullable(),
  due_tz: z.string().nullable(),
  local_due: z.string().nullable().default(null),
  due_disambiguation: z.enum(["earlier", "later"]).nullable().default(null),
  hold_reason: z.string().nullable(),
  unscheduled_change: z.boolean().optional(),
  operation: z
    .object({ id: z.string(), state: z.string().default("published") })
    .nullable()
    .default(null),
  actions: z.array(z.string()),
});

export type Target = z.infer<typeof target>;

/** Whether the server holds a posting record for the target: a sending was made, or the post went out. */
export const hasRecord = (one: Target): boolean => one.operation !== null || one.published_at !== null;

const TO_BE_SENT: ReadonlySet<string> = new Set(["scheduled", "needs_approval", "approved"]);

/** Still due to be sent: the server keeps its channel and its language until it is unscheduled. */
export const isToBeSent = (one: Target): boolean => TO_BE_SENT.has(one.schedule_state);

/** A send names the version this page read, so a page that is behind sends nothing. */
export const versionHeader = (version: string | null) => ({ "If-Match": `"${version}"` });

/**
 * Someone else saved since this page read the post: nothing was sent, and the composer asks whose words stay. Answers
 * null for that refusal and passes every other one on.
 */
export const unlessStale =
  (onStale: (theirs: string) => void) =>
  (error: unknown): null => {
    if (!(error instanceof ApiError) || error.code !== "precondition_failed") throw error;
    onStale(error.details?.current_version_id ?? "");
    return null;
  };

const isOut = (one: Target): boolean => one.published_at !== null;

/** Some of the post went out: its channels and languages are fixed. */
export const isLive = (targets: readonly Target[]): boolean => targets.some(isOut);

/** The server lists an edit of a channel that has the post, so the change goes as an edit the person sends. */
export const isEditing = (targets: readonly Target[]): boolean =>
  targets.some((one) => isOut(one) && one.actions.includes("edit"));

/** The channel has the post and lists no edit of it: it is shown, never changed. */
export const isOutForGood = (one: Target): boolean => isOut(one) && !one.actions.includes("edit");

/** A change to the post a channel has is not over yet, during which the server takes no edit of the post. */
export const isSending = (one: Target): boolean =>
  isOut(one) && one.operation !== null && !hasEnded(one.operation.state);

/** Such a change that waits for a person or a reconnection, so it does not end by itself. */
export const isStuck = (one: Target): boolean => isSending(one) && needsDecision(one.operation?.state ?? "");

/** A post sent now that is not out yet, and whose sending has neither ended nor stopped for a person. */
export const isOnItsWay = (targets: readonly Target[], sent: readonly string[]): boolean =>
  targets.some(
    (one) =>
      sent.includes(one.variant_id) &&
      one.published_at === null &&
      (one.operation === null || !(hasEnded(one.operation.state) || needsDecision(one.operation.state))),
  );

/** The variant keys of the channels that are out for good. */
export const outKeys = (targets: readonly Target[]): ReadonlySet<string> =>
  new Set(
    targets.filter(isOutForGood).map((one) => variantKey({ channelId: one.channel_id, locale: one.locale })),
  );

export const profileSchema = z.object({ default_tz: z.string() });

const instantParam = z.iso.datetime({ offset: true });

/**
 * The schedule field's first value when the address names a time (an ISO instant): the wall time in the zone, only for a
 * time still to come. A missing, unreadable or past value gives nothing, and the composer opens as it always did.
 */
export function startingWhen(raw: string | null, zone: string, now: Date): string | undefined {
  const parsed = instantParam.safeParse(raw);
  if (!parsed.success || !browserKnowsZone(zone)) return undefined;
  const at = new Date(parsed.data);
  return at.getTime() > now.getTime() ? wallClock(zone, at) : undefined;
}

export const detailSchema = z.object({
  id: z.string(),
  current_version_id: z.string(),
  variants: z.array(detailVariant),
  targets: z.array(target),
  approval_covers: z.boolean().default(false),
  approval_reviewers: reviewerSteps.optional(),
  approval_asked: z.boolean().default(false),
  can_ask_approval: z.boolean().default(false),
  can_cancel_ask: z.boolean().default(false),
  /** The request under which an edit of this post waits for approval. */
  waiting_edit: z.string().nullable().default(null),
});
export type Detail = z.infer<typeof detailSchema>;

/** Whether an approval policy covers the post, so scheduling it asks for approval, and who reviews it. */
export interface Approval {
  covers: boolean;
  reviewers: z.infer<typeof reviewerSteps> | undefined;
  /** The post was sent for approval by hand. */
  asked: boolean;
  canAsk: boolean;
  canCancel: boolean;
  waitingEdit: string | null;
}

export const approvalOf = (detail: Detail | null | undefined): Approval => ({
  covers: detail?.approval_covers ?? false,
  reviewers: detail?.approval_reviewers,
  asked: detail?.approval_asked ?? false,
  canAsk: detail?.can_ask_approval ?? false,
  canCancel: detail?.can_cancel_ask ?? false,
  waitingEdit: detail?.waiting_edit ?? null,
});

/** One channel's variant as the person edits it: the text and files may follow the base or be their own. */
export interface VariantDoc {
  channelId: string;
  locale: string | null;
  postType: PostType;
  override: string | null;
  threadParts: string[];
  firstComment: string;
  mediaOverride: Medium[] | null;
  settings: Variant["settings"];
  /** Sent while the variant has no files; files take its place. */
  card?: Variant["card"];
  /** The channel's signature and UTM values, laid over the shared text while the variant follows it. */
  layer?: TextDefaults | undefined;
  /** The AI answers behind the variant's text; an empty list takes the mark off. */
  aiIds?: string[] | undefined;
  [PARTS_READ]?: symbol;
}

/**
 * Marks a list of parts read from the server, so that one brought back or settled over another is told apart. A copy of
 * the variant keeps it; it is never sent or stored.
 */
export const PARTS_READ: unique symbol = Symbol("parts read");

export interface Doc {
  base: string;
  /** The AI answers behind the shared text, for a channel that takes it. */
  baseIds?: string[] | undefined;
  baseMedia: Medium[];
  variants: VariantDoc[];
  /** The texts known to be an AI answer word for word, which the mark is worded by; never sent. */
  aiExact?: string[] | undefined;
}

/**
 * The identity of a variant in the editor: its channel, and its language when it has one. It is safe in an element id and
 * a field name, which the server key of a channel and locale is not.
 */
export const variantKey = (variant: Pick<VariantDoc, "channelId" | "locale">): string =>
  variant.locale === null ? variant.channelId : `${variant.channelId}~${variant.locale}`;

export const EMPTY_DOC: Doc = { base: "", baseMedia: [], variants: [] };

export const textOf = (doc: Doc, variant: VariantDoc): string =>
  variant.override ?? (variant.layer ? applyDefaults(doc.base, variant.layer) : doc.base);
export const mediaOf = (doc: Doc, variant: VariantDoc): Medium[] => variant.mediaOverride ?? doc.baseMedia;

/**
 * A channel that is out for good keeps its own text and files, so a change to the shared ones never reaches it and a
 * save sends it as it was stored.
 */
export function keptAsSent(doc: Doc, out: ReadonlySet<string>): Doc {
  if (out.size === 0) return doc;
  const variants = doc.variants.map((variant) =>
    out.has(variantKey(variant))
      ? { ...variant, override: textOf(doc, variant), mediaOverride: mediaOf(doc, variant) }
      : variant,
  );
  return { ...doc, variants };
}

/** The variant keys of the channels that have the post. */
export const sentKeys = (targets: readonly Target[]): ReadonlySet<string> =>
  new Set(targets.filter(isOut).map((one) => variantKey({ channelId: one.channel_id, locale: one.locale })));

/**
 * The document with each of these variants as `stored` holds it, whatever was typed into it or the shared text. A
 * variant that reads the same here keeps its stored form, so a document nobody changed still equals the saved one.
 */
export function asStored(doc: Doc, stored: Doc, keys: ReadonlySet<string>): Doc {
  if (keys.size === 0) return doc;
  const was = new Map(stored.variants.map((variant) => [variantKey(variant), variant]));
  const variants = doc.variants.map((variant) => {
    const held = keys.has(variantKey(variant)) ? was.get(variantKey(variant)) : undefined;
    if (!held) return variant;
    const text = textOf(stored, held);
    const media = mediaOf(stored, held);
    const follows =
      textOf(doc, held) === text && JSON.stringify(mediaOf(doc, held)) === JSON.stringify(media);
    return follows ? held : { ...held, override: text, mediaOverride: media };
  });
  return { ...doc, variants };
}

export function toDraft(doc: Doc): Draft {
  return {
    variants: doc.variants.map((variant) => ({
      channel_id: variant.channelId,
      locale: variant.locale,
      post_type: variant.postType,
      text: textOf(doc, variant),
      parts: [
        ...variant.threadParts.map((text) => ({ kind: "thread_reply" as const, text })),
        ...(variant.firstComment === ""
          ? []
          : [{ kind: "first_comment" as const, text: variant.firstComment }]),
      ],
      settings: variant.settings,
      media: mediaOf(doc, variant),
      ...(variant.card && mediaOf(doc, variant).length === 0 ? { card: variant.card } : {}),
      ...(variant.aiIds ? { ai_assisted: { generation_ids: variant.aiIds } } : {}),
    })),
  };
}

// The server keeps one text per variant, so the base is the text most variants share and the others are overrides.
function mostCommon<T>(items: readonly T[], key: (item: T) => string): T | undefined {
  const counts = new Map<string, { item: T; n: number }>();
  for (const item of items) {
    const entry = counts.get(key(item));
    if (entry) entry.n += 1;
    else counts.set(key(item), { item, n: 1 });
  }
  let best: { item: T; n: number } | undefined;
  for (const entry of counts.values()) if (!best || entry.n > best.n) best = entry;
  return best?.item;
}

// A saved text that is some text with the channel's layer on it is read as that text; any other stays as it is.
function underLayer(variant: Draft["variants"][number], layerOf: LayerOf) {
  const layer = layerOf(variant.channel_id.toLowerCase());
  const under = layer ? removeDefaults(variant.text, layer) : null;
  return { variant, layer, under, shared: under ?? variant.text };
}

export function fromDraft(draft: Draft, layerOf: LayerOf = NO_LAYER): Doc {
  const read = draft.variants.map((variant) => underLayer(variant, layerOf));
  const base = mostCommon(read, (one) => one.shared)?.shared ?? "";
  const mediaKey = (media: Medium[]) => JSON.stringify(media);
  const baseMedia = mostCommon(draft.variants, (variant) => mediaKey(variant.media))?.media ?? [];
  const baseIds = [
    ...new Set(
      read
        .filter((one) => one.under === base || one.variant.text === base)
        .flatMap((one) => one.variant.ai_assisted?.generation_ids ?? []),
    ),
  ];
  // A text stored as wholly AI's stays so until it is edited.
  const aiExact = draft.variants
    .filter((variant) => variant.ai_assisted?.level === "full")
    .flatMap((variant) => [variant.text, ...variant.parts.map((part) => part.text)]);
  return {
    base,
    ...(baseIds.length > 0 ? { baseIds } : {}),
    ...(aiExact.length > 0 ? { aiExact } : {}),
    baseMedia,
    variants: read.map(({ variant, layer, under }) => ({
      channelId: variant.channel_id.toLowerCase(),
      locale: variant.locale,
      postType: variant.post_type,
      override: under === base || variant.text === base ? null : variant.text,
      ...(under === base ? { layer } : {}),
      threadParts: variant.parts.filter((part) => part.kind === "thread_reply").map((part) => part.text),
      firstComment: variant.parts.findLast((part) => part.kind === "first_comment")?.text ?? "",
      mediaOverride: mediaKey(variant.media) === mediaKey(baseMedia) ? null : variant.media,
      settings: variant.settings,
      ...(variant.card ? { card: variant.card } : {}),
      ...(variant.ai_assisted ? { aiIds: variant.ai_assisted.generation_ids } : {}),
      ...(variant.parts.length > 0 ? { [PARTS_READ]: Symbol() } : {}),
    })),
  };
}

export function docOfDetail(detail: Detail, layerOf: LayerOf = NO_LAYER): Doc | undefined {
  const parsed = draftSchema.safeParse({
    variants: detail.variants.map(({ media, ...variant }) => ({
      ...variant,
      media: media
        .toSorted((a, b) => a.position - b.position)
        .map(({ position: _position, ...medium }) => medium),
    })),
  });
  return parsed.success ? fromDraft(parsed.data, layerOf) : undefined;
}

function newVariant(channelId: string): VariantDoc {
  return {
    channelId,
    locale: null,
    postType: "text",
    override: null,
    threadParts: [],
    firstComment: "",
    mediaOverride: null,
    settings: {},
  };
}

/** The channels picked, in the order they were picked; a channel kept keeps its edits. */
export function withChannels(doc: Doc, channelIds: readonly string[], layerOf: LayerOf = NO_LAYER): Doc {
  const kept = doc.variants.filter((variant) => channelIds.includes(variant.channelId));
  const added = channelIds
    .filter((id) => !kept.some((variant) => variant.channelId === id))
    .map((id) => ({
      ...newVariant(id),
      layer: layerOf(id),
      ...(doc.baseIds ? { aiIds: doc.baseIds } : {}),
    }));
  return { ...doc, variants: [...kept, ...added] };
}

/** The channel goes back to the shared text, and to what is known of where that text came from. */
export const withShared = (doc: Doc, key: string): Doc =>
  withVariant(doc, key, { override: null, ...(doc.baseIds ? { aiIds: doc.baseIds } : {}) });

/** The most variants a post holds, the same cap the server applies. */
export const MAX_VARIANTS = 100;

const LOCALE_SHAPE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

/** A language tag in the case the server stores it, or nothing when the text is not a BCP 47 tag. */
export function canonicalLocale(text: string): string | undefined {
  if (!LOCALE_SHAPE.test(text) || text.length > 35) return undefined;
  try {
    return Intl.getCanonicalLocales(text)[0];
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** A variant of the same channel in another language: its own text to write, no files, and the default settings. */
export function withLanguage(doc: Doc, key: string, locale: string): Doc {
  const source = doc.variants.find((variant) => variantKey(variant) === key);
  if (!source || doc.variants.length >= MAX_VARIANTS) return doc;
  // The server gives a new language the answers of its channel; named here, so that they are not taken off by mistake.
  const marked = doc.variants.filter((one) => one.channelId === source.channelId);
  const aiIds = [...new Set(marked.flatMap((one) => one.aiIds ?? []))].slice(0, 100);
  const added: VariantDoc = {
    ...newVariant(source.channelId),
    locale,
    override: "",
    mediaOverride: [],
    ...(aiIds.length > 0 ? { aiIds } : {}),
  };
  return doc.variants.some((one) => variantKey(one) === variantKey(added))
    ? doc
    : { ...doc, variants: [...doc.variants, added] };
}

const savedLocales = z.object({
  variants: z.array(z.object({ channelId: z.string(), locale: z.string().nullable() })),
});

// The saved variants whose key no variant on screen has, by channel: what a changed language was before.
function unmatchedSaved(doc: Doc, saved: string): Map<string, (string | null)[]> {
  const kept = savedLocales.safeParse(JSON.parse(saved));
  const here = new Set(doc.variants.map(variantKey));
  const left = new Map<string, (string | null)[]>();
  for (const was of kept.success ? kept.data.variants : []) {
    if (!here.has(variantKey(was))) left.set(was.channelId, [...(left.get(was.channelId) ?? []), was.locale]);
  }
  return left;
}

/** Whether the saved document and this one differ by the language of variants alone: the same channels, other languages. */
export function localeOnlyChange(doc: Doc, saved: string): boolean {
  const kept = savedLocales.safeParse(JSON.parse(saved));
  if (!kept.success || kept.data.variants.length !== doc.variants.length) return false;
  const channels = (ids: readonly string[]) => ids.toSorted().join(",");
  const same =
    channels(kept.data.variants.map((one) => one.channelId)) ===
    channels(doc.variants.map((one) => one.channelId));
  return (
    same &&
    doc.variants.some((variant) => !kept.data.variants.some((was) => variantKey(was) === variantKey(variant)))
  );
}

/** The languages the server last saved, put back on the variants whose key it does not hold; text and files stay as typed. */
export function revertLocales(doc: Doc, saved: string): Doc {
  const left = unmatchedSaved(doc, saved);
  const savedKeys = new Set((savedLocales.safeParse(JSON.parse(saved)).data?.variants ?? []).map(variantKey));
  return {
    ...doc,
    variants: doc.variants.map((variant) => {
      if (savedKeys.has(variantKey(variant))) return variant;
      const was = left.get(variant.channelId);
      return was && was.length > 0 ? { ...variant, locale: was.shift() ?? null } : variant;
    }),
  };
}

export type MediaRef = Medium;
type MediaKind = "image" | "video";

function retyped(
  variant: VariantDoc,
  media: readonly Medium[],
  kindOf: (id: string) => MediaKind,
  provider: Provider | undefined,
) {
  const next = typeFor(media, kindOf);
  return provider && postTypesOf(provider).includes(next) ? { ...variant, postType: next } : variant;
}

/** The files of one channel's variant (or, on the first tab, of the base) replaced by `media`. */
export function withMedia(
  doc: Doc,
  tab: string,
  media: Medium[],
  how: { kindOf: (mediaId: string) => MediaKind; providerOf: (channelId: string) => Provider | undefined },
): Doc {
  if (tab === "all") {
    return {
      ...doc,
      baseMedia: media,
      variants: doc.variants.map((variant) =>
        variant.mediaOverride === null
          ? retyped(variant, media, how.kindOf, how.providerOf(variant.channelId))
          : variant,
      ),
    };
  }
  return {
    ...doc,
    variants: doc.variants.map((variant) =>
      variantKey(variant) === tab
        ? { ...retyped(variant, media, how.kindOf, how.providerOf(variant.channelId)), mediaOverride: media }
        : variant,
    ),
  };
}

export const mediaIdsOf = (doc: Doc): string[] => [
  ...new Set([...doc.baseMedia, ...doc.variants.flatMap((one) => mediaOf(doc, one))].map((m) => m.media_id)),
];

/**
 * The document without one refused file. `channelId` names the only channel to take it from, so the others keep it;
 * null takes it from everything, the card pictures included.
 */
export function withoutFile(
  doc: Doc,
  mediaId: string,
  channelId: string | null,
  how: Parameters<typeof withMedia>[3],
): Doc {
  const gone = (id: string) => id.toLowerCase() === mediaId;
  const keep = (media: readonly Medium[]) => media.filter((one) => !gone(one.media_id));
  const shared =
    channelId === null && doc.baseMedia.some((one) => gone(one.media_id))
      ? withMedia(doc, "all", keep(doc.baseMedia), how)
      : doc;
  return {
    ...shared,
    variants: shared.variants.map((variant) => {
      if (channelId !== null && variant.channelId.toLowerCase() !== channelId) return variant;
      const mine = mediaOf(doc, variant);
      const own = channelId !== null || variant.mediaOverride !== null;
      const media = keep(mine);
      const taken =
        own && media.length < mine.length
          ? {
              ...retyped(variant, media, how.kindOf, how.providerOf(variant.channelId)),
              mediaOverride: media,
            }
          : variant;
      if (!taken.card?.image || !gone(taken.card.image.media_id)) return taken;
      const { image: _image, ...card } = taken.card;
      return { ...taken, card };
    }),
  };
}

export function withVariant(doc: Doc, key: string, change: Partial<VariantDoc>): Doc {
  return {
    ...doc,
    variants: doc.variants.map((variant) =>
      variantKey(variant) === key ? { ...variant, ...change } : variant,
    ),
  };
}

const BASIC_TYPES: readonly PostType[] = ["text", "image", "multi_image", "video"];

/** The post types the channel's provider takes, asked of the rule the server uses. */
export function postTypesOf(provider: Provider): PostType[] {
  const rules = { capabilities: provider.capabilities, followUpRoles: [] };
  return BASIC_TYPES.filter((type) =>
    supportsVariant(
      { channel_id: "", locale: null, post_type: type, text: "", parts: [], settings: {}, media: [] },
      rules,
    ),
  );
}

export interface Counter {
  kind: "length" | "bytes";
  used: number;
  limit: number;
}

const encoder = new TextEncoder();

/** The text of a variant with the values of its variables written in; a name with no value stays as it is. */
export function substitute(doc: Doc, values: Readonly<Record<string, string>>): Doc {
  const put = (text: string) => resolveVariables(text, values);
  return {
    ...doc,
    base: put(doc.base),
    variants: doc.variants.map((variant) => ({
      ...variant,
      override: variant.override === null ? null : put(variant.override),
      threadParts: variant.threadParts.map(put),
      firstComment: put(variant.firstComment),
    })),
  };
}

/** How the channel's provider writes a mention; none when it writes the plain handle. */
export const mentionSyntaxOf = (provider: Provider | undefined) =>
  provider?.mention_syntax == null ? undefined : { template: provider.mention_syntax };

/** What travels with a text: a file may shorten the limit, and some settings are counted in it. */
export interface Sent {
  captioned?: boolean;
  settings?: Readonly<Record<string, unknown>>;
}

/** What the channel's provider is sent, counted by the server's own function, each mention in the provider's form. */
export function countersOf(provider: Provider, shown: string, sent: Sent = {}): Counter[] {
  const text = renderMentions(shown, mentionSyntaxOf(provider));
  const { text_length: length, caption_length: caption, text_bytes: bytes } = provider.limits;
  const rules = {
    counting: provider.counting,
    limits: {
      ...(length === undefined ? {} : { textLength: { value: length } }),
      ...(caption === undefined ? {} : { captionLength: { value: caption } }),
    },
    settingsInTextLimit: provider.settings_in_text_limit,
  };
  const found = measureText(text, rules, sent);
  return [
    ...(found.limit === undefined
      ? []
      : [{ kind: "length" as const, used: found.counted, limit: found.limit }]),
    ...(bytes === undefined
      ? []
      : [{ kind: "bytes" as const, used: encoder.encode(text).length, limit: bytes }]),
  ];
}

export const overBy = (counters: readonly Counter[]): number =>
  Math.max(0, ...counters.map((counter) => counter.used - counter.limit));

export interface Issue {
  channelId: string;
  /** The variant the check names, by its key. */
  variant: string;
  key: string;
  reason: string;
  over?: number;
  /** Too many files because one is a GIF, which this network posts alone. */
  gifAlone?: true;
  /** The variables still in the text, for `variable_unresolved`. */
  names?: string[];
}

// The names left in the text and in each part, which the server refuses to send.
function variableIssues(channelId: string, variant: string, sent: Variant): Issue[] {
  const found = [sent.text, ...sent.parts.map((part) => part.text)].map(unresolvedVariables);
  return found.flatMap((names, at): Issue[] =>
    names.length === 0
      ? []
      : [
          {
            channelId,
            variant,
            key: at === 0 ? "text" : `parts.${at - 1}`,
            reason: "variable_unresolved",
            names,
          },
        ],
  );
}

function variantIssues(variant: VariantDoc, sent: Variant, provider: Provider): Issue[] {
  const issues: Issue[] = variableIssues(variant.channelId, variantKey(variant), sent);
  const add = (key: string, reason: string, over?: number) =>
    issues.push({
      channelId: variant.channelId,
      variant: variantKey(variant),
      key,
      reason,
      ...(over === undefined ? {} : { over }),
    });
  const rules = { capabilities: provider.capabilities, followUpRoles: provider.follow_up_roles };
  if (!supportsVariant(sent, rules)) add("post_type", "unsupported");
  const settings = sent.settings;
  const captioned = sent.media.length > 0;
  const textOver = overBy(countersOf(provider, sent.text, { captioned, settings }));
  if (textOver > 0) add("text", "too_long", textOver);
  sent.parts.forEach((part, at) => {
    const over = overBy(countersOf(provider, part.text, { settings }));
    if (over > 0) add(`parts.${at}`, "too_long", over);
  });
  const altLength = provider.limits.alt_length;
  const long = sent.media.some((one) => altLength && [...(one.alt_text ?? "")].length > altLength);
  if (long) add("media", "alt_too_long");
  if (sent.text.trim() === "" && sent.media.length === 0) add("text", "empty");
  return issues;
}

/** What is known of the files of a draft, by id. */
export type FileKinds = ReadonlyMap<
  string,
  { readonly mime: string; readonly animated?: boolean | undefined }
>;

const COUNT_LIMITS = {
  mediaMaxCount: "media_max_count",
  videoMaxCount: "video_max_count",
  mediaMaxCountWithVideo: "media_max_count_with_video",
  mediaMaxCountWithAnimation: "media_max_count_with_animation",
} as const;

// A file not read yet counts as a file of no kind.
function tooMany(sent: Variant, provider: Provider, files: FileKinds): boolean {
  const limits = Object.fromEntries(
    Object.entries(COUNT_LIMITS).flatMap(([rule, name]) => {
      const value = provider.limits[name];
      return value === undefined ? [] : [[rule, { value }]];
    }),
  );
  const facts = sent.media.map(({ media_id }) => ({ mime: files.get(media_id)?.mime ?? "", bytes: 0 }));
  return mediaSetExcess(facts, { limits }) !== undefined;
}

/** What blocks scheduling, by the rules the server applies at schedule time. */
export function issuesOf(
  doc: Doc,
  providerOf: (channelId: string) => Provider | undefined,
  files: FileKinds = new Map(),
): Issue[] {
  const sent = toDraft(doc).variants;
  return doc.variants.flatMap((variant, at) => {
    const provider = providerOf(variant.channelId);
    const one = sent[at];
    if (!provider || !one) return [];
    const found = variantIssues(variant, one, provider);
    const media = (reason: string): Issue => ({
      channelId: variant.channelId,
      variant: variantKey(variant),
      key: "media",
      reason,
    });
    if (lacksFile(one, (id) => files.get(id)?.mime)) found.push(media("empty"));
    if (tooMany(one, provider, files)) {
      const gifAlone =
        provider.limits.media_max_count_with_animation === 1 &&
        one.media.length > 1 &&
        one.media.some(({ media_id }) => files.get(media_id)?.mime === "image/gif");
      found.push({ ...media("too_many"), ...(gifAlone ? { gifAlone } : {}) });
    }
    return found;
  });
}

export interface HashtagWarning {
  channelId: string;
  variant: string;
  count: number;
  cap: number;
}

export interface StillWarning {
  channelId: string;
  variant: string;
  still: true;
}
export type Warned = HashtagWarning | StillWarning;

/**
 * The channels that move only some kinds of file and are sent a moving picture of another, which arrives still; a
 * warning, never a block.
 */
export function stillWarningsOf(
  doc: Doc,
  providerOf: (channelId: string) => Provider | undefined,
  files: FileKinds,
): StillWarning[] {
  const sent = toDraft(doc).variants;
  return doc.variants.flatMap((variant, at): StillWarning[] => {
    const moves = providerOf(variant.channelId)?.animation_types;
    const stands = sent[at]?.media.some(({ media_id }) => {
      const file = files.get(media_id);
      return (
        file?.animated === true && file.mime.startsWith("image/") && moves?.includes(file.mime) === false
      );
    });
    return stands ? [{ channelId: variant.channelId, variant: variantKey(variant), still: true }] : [];
  });
}

/** The channels whose text holds more hashtags than the provider documents; a warning, never a block. */
export function hashtagWarningsOf(
  doc: Doc,
  providerOf: (channelId: string) => Provider | undefined,
): HashtagWarning[] {
  return doc.variants.flatMap((variant): HashtagWarning[] => {
    const cap = providerOf(variant.channelId)?.limits.hashtag_max_count;
    const count = hashtagCount(textOf(doc, variant));
    return cap !== undefined && count > cap
      ? [{ channelId: variant.channelId, variant: variantKey(variant), count, cap }]
      : [];
  });
}
