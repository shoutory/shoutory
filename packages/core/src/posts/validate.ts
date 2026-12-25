import { lacksFile, supportsVariant, type Variant } from "../content/document.js";
import { type MentionSyntax, renderMentions } from "../content/mentions.js";
import { unresolvedVariables } from "../content/variables.js";
import { type CountingRule, countText } from "../counting/count-text.js";
import {
  altExcess,
  asSent,
  type MediaFacts,
  type MediaRules,
  mediaFits,
  mediaSetExcess,
} from "../media/media.js";

/** The part of a channel's rules that one message's text is held to. */
export interface TextRules {
  readonly counting: CountingRule;
  readonly limits: MediaRules["limits"];
  /** Settings whose text the network counts in the limit of every message, links at their full length. */
  readonly settingsInTextLimit?: readonly string[] | undefined;
}

/** What a channel's manifest says about a post, as plain data: the one function below never sees a provider. */
export interface ChannelRules extends MediaRules, TextRules {
  readonly followUpRoles: readonly string[];
  readonly mentionSyntax?: MentionSyntax | undefined;
}

export type IssueCode =
  | "too_long"
  | "empty"
  | "unsupported"
  | "too_many"
  | "too_large"
  | "variable_unresolved"
  | "media_unavailable"
  | "settings_undeclared"
  | "settings_type"
  // The codes a schedule gives for its time.
  | "invalid_local"
  | "invalid_zone"
  | "local_time_nonexistent"
  | "local_time_ambiguous"
  | "in_the_past";
export type FixHint =
  | "change_setting"
  | "change_time"
  | "shorten_text"
  | "add_content"
  | "change_post_type"
  | "reduce_media"
  | "fill_variable"
  | "replace_media";

export interface Issue {
  code: IssueCode;
  field: "text" | "parts" | "post_type" | "media" | "local_due" | `settings.${string}`;
  part_index?: number;
  limit?: number;
  actual?: number;
  /** The one file the issue is about, where only one is. */
  media_id?: string;
  fix_hint: FixHint;
}

export interface Count {
  field: "text" | "parts";
  part_index?: number;
  counted_length: number;
  limit?: number;
}

export interface ChannelVerdict {
  channel_id: string;
  valid: boolean;
  issues: Issue[];
  counts: Count[];
}

const HINTS: Record<IssueCode, FixHint> = {
  too_long: "shorten_text",
  empty: "add_content",
  unsupported: "change_post_type",
  too_many: "reduce_media",
  too_large: "reduce_media",
  variable_unresolved: "fill_variable",
  media_unavailable: "replace_media",
  settings_undeclared: "change_setting",
  settings_type: "change_setting",
  invalid_local: "change_time",
  invalid_zone: "change_time",
  local_time_nonexistent: "change_time",
  local_time_ambiguous: "change_time",
  in_the_past: "change_time",
};
export const issue = (code: IssueCode, field: Issue["field"], more: Partial<Issue> = {}): Issue => ({
  code,
  field,
  ...more,
  fix_hint: HINTS[code],
});

// A setting's text is counted as written: no link is shortened and no mention is cut.
function countedSettings(settings: Readonly<Record<string, unknown>>, rules: TextRules): number {
  const asWritten: CountingRule = { unit: rules.counting.unit, weights: rules.counting.weights };
  return (rules.settingsInTextLimit ?? []).reduce((sum, key) => {
    const value = settings[key];
    return sum + (typeof value === "string" ? countText(asWritten, value) : 0);
  }, 0);
}

/**
 * The counted length of one message and the first limit it passes. `captioned` says the text travels with a file, where
 * a network may hold it to a shorter limit.
 */
export function measureText(
  text: string,
  rules: TextRules,
  { captioned = false, settings = {} }: { captioned?: boolean; settings?: Readonly<Record<string, unknown>> },
) {
  const { textLength, captionLength, textBytes } = rules.limits;
  const counted = countText(rules.counting, text) + countedSettings(settings, rules);
  const limit = ((captioned ? captionLength : undefined) ?? textLength)?.value;
  const bytes = countText({ unit: "bytes" }, text);
  const long = limit !== undefined && counted > limit ? { limit, actual: counted } : undefined;
  const heavy = textBytes && bytes > textBytes.value ? { limit: textBytes.value, actual: bytes } : undefined;
  return { counted, limit, excess: long ?? heavy };
}

function textIssues(variant: Variant, rules: ChannelRules): { issues: Issue[]; counts: Count[] } {
  const issues: Issue[] = [];
  const counts: Count[] = [];
  const texts = [variant.text, ...variant.parts.map((part) => part.text)];
  texts.forEach((text, at) => {
    const field = at === 0 ? "text" : "parts";
    const place = at === 0 ? {} : { part_index: at - 1 };
    const captioned = at === 0 && variant.media.length > 0;
    const rendered = renderMentions(text, rules.mentionSyntax);
    const found = measureText(rendered, rules, { captioned, settings: variant.settings });
    const { limit } = found;
    counts.push({
      field,
      ...place,
      counted_length: found.counted,
      ...(limit === undefined ? {} : { limit }),
    });
    if (found.excess) issues.push(issue("too_long", field, { ...place, ...found.excess }));
    if (unresolvedVariables(text).length > 0) issues.push(issue("variable_unresolved", field, place));
  });
  return { issues, counts };
}

const NOT_READY: MediaFacts = { mime: "", bytes: 0 };

function mediaIssues(variant: Variant, rules: ChannelRules, ready: ReadonlyMap<string, MediaFacts>): Issue[] {
  const out: Issue[] = [];
  const files = variant.media.map((one) => {
    const facts = ready.get(one.media_id.toLowerCase());
    return facts && asSent(facts, rules);
  });
  const together = mediaSetExcess(
    files.map((facts) => facts ?? NOT_READY),
    rules,
  );
  if (together) {
    const { heavy, ...found } = together;
    out.push(issue(heavy ? "too_large" : "too_many", "media", found));
  }
  if (files.some((facts) => !facts || !mediaFits({ ...facts, count: 1 }, rules).ok)) {
    out.push(issue("media_unavailable", "media"));
  }
  const long = variant.media.flatMap((one) => altExcess(one.alt_text, rules) ?? []);
  if (long[0]) out.push(issue("too_long", "media", long[0]));
  return out;
}

function variantVerdict(
  variant: Variant,
  rules: ChannelRules,
  ready: ReadonlyMap<string, MediaFacts>,
): { issues: Issue[]; counts: Count[] } {
  const issues: Issue[] = [];
  if (!supportsVariant(variant, rules)) issues.push(issue("unsupported", "post_type"));
  const text = textIssues(variant, rules);
  issues.push(...text.issues);
  if (variant.text.trim() === "" && variant.media.length === 0) issues.push(issue("empty", "text"));
  if (lacksFile(variant, (id) => ready.get(id.toLowerCase())?.mime)) issues.push(issue("empty", "media"));
  issues.push(...mediaIssues(variant, rules, ready));
  return { issues, counts: text.counts };
}

/**
 * The verdict of a post request, per channel. It reads only what it is given, so the composer, a create, a schedule and
 * the validate call reach the same answer; it writes nothing and calls nothing.
 */
export function validatePostRequest(
  variants: readonly Variant[],
  rules: ReadonlyMap<string, ChannelRules>,
  ready: ReadonlyMap<string, MediaFacts>,
): { valid: boolean; channels: ChannelVerdict[] } {
  const byChannel = new Map<string, ChannelVerdict>();
  for (const variant of variants) {
    const id = variant.channel_id.toLowerCase();
    const channelRules = rules.get(id);
    const verdict = byChannel.get(id) ?? { channel_id: id, valid: true, issues: [], counts: [] };
    if (channelRules) {
      const found = variantVerdict(variant, channelRules, ready);
      verdict.issues.push(...found.issues);
      verdict.counts.push(...found.counts);
    }
    verdict.valid = verdict.issues.length === 0;
    byChannel.set(id, verdict);
  }
  const channels = [...byChannel.values()];
  return { valid: channels.every((channel) => channel.valid), channels };
}
