import { supportsVariant, type Variant } from "../content/document.js";
import { type MentionSyntax, renderMentions } from "../content/mentions.js";
import { unresolvedVariables } from "../content/variables.js";
import { type CountingRule, countText } from "../counting/count-text.js";
import { type MediaFacts, type MediaRules, mediaFits } from "../media/media.js";

/** What a channel's manifest says about a post, as plain data: the one function below never sees a provider. */
export interface ChannelRules extends MediaRules {
  readonly followUpRoles: readonly string[];
  readonly counting: CountingRule;
  readonly mentionSyntax?: MentionSyntax | undefined;
}

export type IssueCode =
  | "too_long"
  | "empty"
  | "unsupported"
  | "too_many"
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

function textIssues(variant: Variant, rules: ChannelRules): { issues: Issue[]; counts: Count[] } {
  const limit = rules.limits.textLength?.value;
  const issues: Issue[] = [];
  const counts: Count[] = [];
  const texts = [variant.text, ...variant.parts.map((part) => part.text)];
  texts.forEach((text, at) => {
    const field = at === 0 ? "text" : "parts";
    const place = at === 0 ? {} : { part_index: at - 1 };
    const counted = countText(rules.counting, renderMentions(text, rules.mentionSyntax));
    counts.push({ field, ...place, counted_length: counted, ...(limit === undefined ? {} : { limit }) });
    if (limit !== undefined && counted > limit) {
      issues.push(issue("too_long", field, { ...place, limit, actual: counted }));
    }
    if (unresolvedVariables(text).length > 0) issues.push(issue("variable_unresolved", field, place));
  });
  return { issues, counts };
}

function mediaIssues(variant: Variant, rules: ChannelRules, ready: ReadonlyMap<string, MediaFacts>): Issue[] {
  const out: Issue[] = [];
  const most = rules.limits.mediaMaxCount?.value;
  if (most !== undefined && variant.media.length > most) {
    out.push(issue("too_many", "media", { limit: most, actual: variant.media.length }));
  }
  const refused = variant.media.some((one) => {
    const facts = ready.get(one.media_id.toLowerCase());
    return !facts || !mediaFits({ ...facts, count: 1 }, rules).ok;
  });
  if (refused) out.push(issue("media_unavailable", "media"));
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
