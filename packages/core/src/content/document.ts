import { z } from "zod";
import { type CountingRule, countText } from "../counting/count-text.js";
import { AI_LEVELS } from "../provenance.js";

// Checked in full before it reaches the database: Postgres would drop an unknown key, and `jsonb` takes a float. Text
// bounds count code points like `char_length`; byte bounds count the UTF-8 bytes of the text Postgres renders for the
// `jsonb` value, so core and the database agree at the limit.

const POST_TYPES = [
  "text",
  "image",
  "multi_image",
  "video",
  "document",
  "article",
  "reel",
  "story",
  "event",
  "offer",
] as const;

export function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

// jsonb refuses U+0000 and a string that is not well formed UTF-16, so every string of a document must be clean.
const isClean = (text: string) => text.isWellFormed() && !text.includes("\u0000");
const cleanText = z.string().refine(isClean, { message: "well-formed text with no U+0000" });

const chars = (min: number, max: number) =>
  z.string().refine((text) => isClean(text) && codePoints(text) >= min && codePoints(text) <= max, {
    message: `${min} to ${max} characters of well-formed text with no U+0000`,
  });

/** The text of a picture or video for people who cannot see it, on a use in a post and as a file's default. */
export const altTextSchema = chars(0, 2000);

const encoder = new TextEncoder();
const textBytes = (text: string) => encoder.encode(text).length;
// Postgres writes `, ` between members and `: ` after a key; the escapes inside strings are those of JSON.stringify.
const SEPARATOR = 2;

function scalarBytes(value: unknown): number | undefined {
  if (value === null) return 4;
  if (typeof value === "boolean") return value ? 4 : 5;
  if (typeof value === "string") return textBytes(JSON.stringify(value));
  return typeof value === "number" && Number.isFinite(value) ? String(value).length : undefined;
}

function membersOf(node: object): [string | null, unknown][] | undefined {
  if (Array.isArray(node)) return Array.from(node, (item): [null, unknown] => [null, item]);
  const prototype = Object.getPrototypeOf(node);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const entries = Object.entries(node);
  return entries.some(([key]) => key === "__proto__") ? undefined : entries;
}

// Counted without building the text and without recursion, so a very deep value cannot overflow the stack.
export function jsonbBytes(value: unknown, maxDepth = 32): number | undefined {
  let total = 0;
  const pending: [unknown, number][] = [[value, 0]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [node, depth] = next;
    if (typeof node !== "object" || node === null) {
      const size = scalarBytes(node);
      if (size === undefined) return undefined;
      total += size;
      continue;
    }
    const members = membersOf(node);
    if (members === undefined || depth + 1 > maxDepth) return undefined;
    total += 2 + SEPARATOR * Math.max(members.length - 1, 0);
    for (const [key, member] of members) {
      if (key !== null) total += textBytes(JSON.stringify(key)) + SEPARATOR;
      pending.push([member, depth + 1]);
    }
  }
  return total;
}

// The raw size is checked first, so a huge value is refused before the schema walks it. A generated document sees
// only the unchecked input of such a pipe, so each use says what the value is.
const withinBytes = <T extends z.ZodType>(schema: T, max: number, documented: Record<string, unknown>) =>
  z
    .unknown()
    .refine(
      (value) => {
        const size = jsonbBytes(value);
        return size !== undefined && size <= max;
      },
      { message: `plain JSON of at most ${max} bytes, nested at most 32 levels` },
    )
    .pipe(schema)
    .meta(documented);

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const json: z.ZodType<Json> = z.lazy(() =>
  z.union([
    cleanText,
    z.number().refine(Number.isSafeInteger, { message: "an integer within the safe range" }),
    z.boolean(),
    z.null(),
    z.array(json),
    z.record(cleanText, json),
  ]),
);
const jsonObject = z.record(cleanText, json);
// A stated type is taken whole, so a nullable use says that it may be null.
export const OBJECT_OR_NULL = { type: ["object", "null"] };
/** The free-form settings of a variant, bounded; an answer may name it as a field. */
export const settingsSchema = withinBytes(jsonObject, 65536, { type: "object" });

// Stored in the case RFC 5646 section 2.1.1 gives, so one channel cannot hold "en-us" and "en-US" as two targets.
const languageTag = cleanText
  .transform((tag, ctx) => {
    try {
      return Intl.getCanonicalLocales(tag)[0] ?? tag;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      ctx.addIssue({ code: "custom", message: "a BCP 47 language tag" });
      return z.NEVER;
    }
  })
  .pipe(chars(2, 35));

const PART_KINDS = ["thread_reply", "first_comment"] as const;
const partSchema = z.strictObject({ kind: z.enum(PART_KINDS), text: cleanText });
const PARTS_DOCUMENTED = {
  type: "array",
  items: {
    type: "object",
    properties: { kind: { type: "string", enum: PART_KINDS }, text: { type: "string" } },
    required: ["kind", "text"],
    additionalProperties: false,
  },
};
const mediumSchema = z.strictObject({
  media_id: z.guid(),
  alt_text: altTextSchema
    .nullable()
    .optional()
    .describe(
      "Left out, a file already on that variant keeps its text and a file new to it copies the file's default text; null means no text.",
    ),
  crop: withinBytes(jsonObject, 1024, { type: "object" }).nullable().meta(OBJECT_OR_NULL),
});
// A name or password before the host reads as another site's address.
const webAddress = chars(1, 2048).refine(
  (text) => {
    if (!/^https?:\/\/[^\s]+$/i.test(text) || !URL.canParse(text)) return false;
    const { username, password, hostname } = new URL(text);
    // A parser accepts a host of punctuation and writes it encoded: no real host holds a percent sign.
    return username === "" && password === "" && !hostname.includes("%") && !hostname.includes('"');
  },
  { message: "an http or https address" },
);

/** The preview of a link, as it was read and approved: it is never read again when the post goes out. */
export const cardSchema = z.strictObject({
  uri: webAddress,
  title: chars(0, 300),
  description: chars(0, 1000),
  image: z.strictObject({ media_id: z.guid(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
});
export type Card = z.infer<typeof cardSchema>;

/** The answers of the AI a variant's text used. More than this in one text is beyond any real post. */
export const aiAssistedSchema = z.strictObject({
  level: z.enum(AI_LEVELS).optional().describe("Worked out by the server; a sent value is ignored."),
  generation_ids: z
    .array(z.guid().toLowerCase())
    .max(100)
    .describe(
      "Left out, the variant keeps the ids it has. An empty list takes the AI mark off, for a signed-in person only.",
    ),
});

const variantShape = z.strictObject({
  channel_id: z.guid(),
  locale: languageTag.nullable(),
  post_type: z.enum(POST_TYPES),
  text: chars(0, 100000),
  parts: withinBytes(z.array(partSchema), 262144, PARTS_DOCUMENTED),
  settings: settingsSchema,
  media: z.array(mediumSchema).max(32),
  card: cardSchema.optional(),
  ai_assisted: aiAssistedSchema.optional(),
});
const variantSchema = variantShape.refine((variant) => !variant.card || variant.media.length === 0, {
  message: "a link card goes without files",
  path: ["card"],
});

/** The files a variant sends: its own, or the picture of its link card. */
export const sentMediaIds = ({
  media,
  card,
}: Pick<z.infer<typeof variantShape>, "media" | "card">): string[] =>
  (card?.image ? [card.image] : media).map((one) => one.media_id.toLowerCase());

// One variant per channel and locale; a missing locale counts as one value, and a uuid compares in lower case.
export const targetOf = (variant: { channel_id: string; locale: string | null }) =>
  `${variant.channel_id.toLowerCase()} ${variant.locale ?? ""}`;

export const draftSchema = z
  .strictObject({ variants: z.array(variantSchema).max(100) })
  .refine((draft) => new Set(draft.variants.map(targetOf)).size === draft.variants.length, {
    message: "two variants of one channel and locale",
    path: ["variants"],
  });

export type Draft = z.infer<typeof draftSchema>;
export type Variant = Draft["variants"][number];

// The capability a post type needs; a type no capability covers yet is taken by no channel.
const TYPE_CAPABILITY: Record<(typeof POST_TYPES)[number], string | null> = {
  text: "text",
  image: "image",
  multi_image: "image",
  video: "video",
  document: null,
  article: null,
  reel: null,
  story: null,
  event: null,
  offer: null,
};

export function supportsVariant(
  variant: Variant,
  rules: { capabilities: readonly string[]; followUpRoles: readonly string[] },
): boolean {
  const needed = TYPE_CAPABILITY[variant.post_type];
  if (needed === null || !rules.capabilities.includes(needed)) return false;
  if (variant.card && !rules.capabilities.includes("link_card")) return false;
  return variant.parts.every((part) => rules.followUpRoles.includes(part.kind));
}

/** A picture or video post with no file of its kind. A file whose type is not read yet may be of that kind. */
export function lacksFile(variant: Variant, mimeOf: (mediaId: string) => string | undefined): boolean {
  const { post_type: type, media } = variant;
  if (type !== "image" && type !== "multi_image" && type !== "video") return false;
  if (media.length === 0) return true;
  if (type !== "video") return false;
  return media.every((one) => {
    const mime = mimeOf(one.media_id);
    return !!mime && !mime.startsWith("video/");
  });
}

/** The post type that follows from the files; a provider that does not take it keeps what was chosen. */
export function typeFor(
  media: readonly { media_id: string }[],
  kindOf: (mediaId: string) => "image" | "video",
): Variant["post_type"] {
  if (media.length === 0) return "text";
  if (media.some((one) => kindOf(one.media_id) === "video")) return "video";
  return media.length > 1 ? "multi_image" : "image";
}

export interface SettingsIssue {
  variant: number;
  key: string;
  reason: "undeclared" | "type";
  /** The values the channel takes for the key, when it lists them and the value is not one. */
  allowed?: readonly string[];
}

interface TextRule {
  readonly max: number;
  readonly link?: boolean | undefined;
  /** How the channel's network counts a text; UTF-16 units unless it counts code points. */
  readonly counting?: CountingRule | undefined;
}

// A link is sent as written, so it has to be a whole web address with nothing around it.
const WEB_LINK = /^https?:\/\/\S+$/i;
export const isWebLink = (value: string) => WEB_LINK.test(value) && URL.canParse(value);
const lengthOf = (value: string, counting: CountingRule | undefined) =>
  counting?.unit === "codepoints" ? countText(counting, value) : value.length;
/** How far a setting's text runs past its longest, counted in the network's own unit. */
export function settingExcess(value: string, { max, counting }: TextRule) {
  const actual = lengthOf(value, counting);
  return actual > max ? { limit: max, actual } : undefined;
}
const fitsText = (value: string, rule: TextRule) =>
  settingExcess(value, rule) === undefined && (!rule.link || value === "" || isWebLink(value));

// The channel's `providerDefault`, `settingsAllowed` and `settingsText` maps arrive as plain records keyed by the
// lower-case channel id, so core imports nothing from the provider package.
export function settingsIssues(
  draft: Draft,
  providerDefaults: Readonly<Record<string, Readonly<Record<string, string | number | boolean>>>>,
  allowedValues: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>,
  textRules: Readonly<Record<string, Readonly<Record<string, TextRule>>>> = {},
): SettingsIssue[] {
  return draft.variants.flatMap((variant, index) => {
    const id = variant.channel_id.toLowerCase();
    const declared = providerDefaults[id] ?? {};
    return Object.entries(variant.settings).flatMap(([key, value]): SettingsIssue[] => {
      if (!Object.hasOwn(declared, key)) return [{ variant: index, key, reason: "undeclared" }];
      if (typeof value !== typeof declared[key]) return [{ variant: index, key, reason: "type" }];
      const rule = textRules[id]?.[key];
      if (rule && !fitsText(String(value), rule)) return [{ variant: index, key, reason: "type" }];
      const allowed = allowedValues[id]?.[key];
      if (allowed === undefined || allowed.includes(String(value))) return [];
      return [{ variant: index, key, reason: "type", allowed }];
    });
  });
}
