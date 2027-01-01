import {
  type Draft,
  draftSchema,
  type SettingsIssue,
  sentMediaIds,
  settingExcess,
  settingsIssues,
  supportsVariant,
  targetOf,
  type Variant,
} from "@shoutory/core/content";
import { renderMentions } from "@shoutory/core/content/mentions";
import { buildSnapshot, type Resolved, snapshotHash } from "@shoutory/core/content/snapshot";
import { unresolvedVariables } from "@shoutory/core/content/variables";
import { findUrls } from "@shoutory/core/counting";
import { shortenText } from "@shoutory/core/links";
import {
  asSent,
  CARD_IMAGE_RULES,
  fitProfile,
  imageFit,
  isImageType,
  type MediaFacts,
  mediaFits,
  type RejectReason,
} from "@shoutory/core/media";
import { type Issue, type IssueCode, issue, validatePostRequest } from "@shoutory/core/posts/validate";
import { provenanceOf } from "@shoutory/core/provenance";
import type { ReasonCode } from "@shoutory/core/reasons/catalog";
import { resolveLocal } from "@shoutory/core/time";
import type { TenantTx } from "@shoutory/db/context";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import { z } from "zod";
import type { HealthProvider } from "../channels/health.js";
import { channelManifest, type StoredLimits, storedLimitsOf } from "../channels/stored-limits.js";
import { isPast, zoneOf } from "../context/workspace-time.js";
import { callDefiner } from "../errors/definer-refusal.js";
import { Refusal } from "../errors/refusal.js";
import { withAltText } from "./alt-text.js";

export type Providers = Readonly<Record<string, HealthProvider>>;
type Defaults = Readonly<Record<string, string | number | boolean>>;

const MAX_ISSUES = 20;

const unprocessable = (
  reason: ReasonCode,
  rule?: RejectReason,
  more: Record<string, unknown> = {},
): Refusal =>
  new Refusal("unprocessable_content", `draft refused: ${reason}`, {
    details: { reason, ...(rule ? { rule } : {}), ...more },
  });

// Own keys only: a provider id read from a row is never looked up on the prototype.
const providerOf = (providers: Providers, providerId: string): HealthProvider | undefined =>
  Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;

async function providersOfChannels(
  tx: TenantTx,
  workspaceId: string,
  draft: Draft,
  providers: Providers,
  unknown: () => Refusal = () => unprocessable("unknown_channel"),
): Promise<Map<string, HealthProvider>> {
  const ids = [...new Set(draft.variants.map((variant) => variant.channel_id.toLowerCase()))];
  const found = await tx.query<{ id: string; provider_id: string }>(
    "SELECT id, provider_id FROM app.channels WHERE workspace_id = $1 AND id = ANY ($2::uuid[])",
    [workspaceId, ids],
  );
  if (found.rows.length !== ids.length) throw unknown();
  const stored = await storedLimitsOf(tx, workspaceId, ids);
  const byChannel = new Map<string, HealthProvider>();
  for (const { id, provider_id: providerId } of found.rows) {
    const provider = providerOf(providers, providerId);
    if (!provider) {
      throw new Refusal("conflict", "no adapter for the provider", {
        details: { reason: "provider_unavailable" },
      });
    }
    byChannel.set(id, { ...provider, manifest: channelManifest(provider.manifest, stored.get(id)) });
  }
  return byChannel;
}

export interface ReadyMedium {
  id: string;
  sha256: string;
  mime: string;
  width: number;
  height: number;
  /** The size of the `stripped` copy, the one a provider receives. */
  bytes: number;
  durationMs: number | null;
  /** True for a picture that moves. */
  animated: boolean;
}

/** The ready media among `ids`, each with the facts of the copy a provider receives. */
export async function readyMediaOf(
  tx: TenantTx,
  workspaceId: string,
  ids: readonly string[],
): Promise<Map<string, ReadyMedium>> {
  const found = await tx.query<ReadyMedium>(
    `SELECT a.id, encode(a.sha256, 'hex') AS sha256, a.mime, a.width, a.height,
       d.byte_size::float8 AS bytes, a.duration_ms AS "durationMs",
       coalesce(a.codec_facts -> 'animated' = 'true'::jsonb, false) AS animated
     FROM app.media_assets AS a
     JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
       AND d.profile = 'stripped' AND d.state = 'ready'
     WHERE a.workspace_id = $1 AND a.id = ANY ($2::uuid[]) AND a.state = 'ready'`,
    [workspaceId, ids],
  );
  return new Map(found.rows.map((row) => [row.id, row]));
}

// Which file, and on which channel, so the person can be offered to take it off.
function firstMissing(draft: Draft, found: ReadonlyMap<string, ReadyMedium>) {
  for (const variant of draft.variants) {
    const id = sentMediaIds(variant).find((one) => !found.has(one.toLowerCase()));
    if (id) return { media_id: id.toLowerCase(), channel_id: variant.channel_id.toLowerCase() };
  }
  return {};
}

async function readyMedia(
  tx: TenantTx,
  workspaceId: string,
  draft: Draft,
): Promise<Map<string, ReadyMedium>> {
  const ids = [...new Set(draft.variants.flatMap(sentMediaIds))];
  if (ids.length === 0) return new Map();
  const found = await readyMediaOf(tx, workspaceId, ids);
  if (found.size !== ids.length)
    throw unprocessable("media_unavailable", undefined, firstMissing(draft, found));
  checkCards(draft, found);
  return found;
}

// What is wrong with a card's picture, if anything. A card names it by the digest the reader of the post saw, so
// another file cannot stand in for it; one over the card's size is sent as a smaller copy where one can be made.
function cardRefusal({ card }: Variant, ready: ReadonlyMap<string, ReadyMedium>) {
  if (!card?.image) return undefined;
  const image = ready.get(card.image.media_id.toLowerCase());
  if (!image || image.sha256 !== card.image.sha256 || !isImageType(image.mime))
    return { media_id: card.image.media_id.toLowerCase() };
  const fit = imageFit(image, CARD_IMAGE_RULES);
  return fit.ok ? undefined : { media_id: image.id, reason: fit.reason };
}

function checkCards(draft: Draft, ready: ReadonlyMap<string, ReadyMedium>): void {
  for (const variant of draft.variants) {
    const refused = cardRefusal(variant, ready);
    if (refused) {
      const channel_id = variant.channel_id.toLowerCase();
      throw unprocessable("media_unavailable", refused.reason, { media_id: refused.media_id, channel_id });
    }
  }
}

/** The time a schedule takes; validate takes the same. */
export const timeFields = {
  local_due: z.string().max(32),
  due_tz: z.string().max(64).optional(),
  fold: z.enum(["earlier", "later"]).optional(),
};
type AskedTime = { [K in keyof typeof timeFields]?: z.infer<(typeof timeFields)[K]> | undefined };

// The code a schedule would refuse the time with.
async function timeCode(tx: TenantTx, workspaceId: string, asked: AskedTime): Promise<IssueCode | undefined> {
  if (asked.local_due === undefined) return undefined;
  const zone = asked.due_tz ?? (await zoneOf(tx, workspaceId));
  const resolved = resolveLocal(asked.local_due, zone, { user: asked.fold ?? null });
  if (!resolved.ok) return resolved.code;
  return (await isPast(tx, resolved.instant)) ? "in_the_past" : undefined;
}

// A text past its setting's length is reported as a length, with the numbers; any other refusal as a wrong value.
function settingIssue(draft: Draft, found: SettingsIssue, rules: ReturnType<typeof settingsRules>["text"]) {
  const variant = draft.variants[found.variant];
  const rule = rules[variant?.channel_id.toLowerCase() ?? ""]?.[found.key];
  const value = variant?.settings[found.key];
  const over = rule && typeof value === "string" ? settingExcess(value, rule) : undefined;
  return over
    ? issue("too_long", `settings.${found.key}`, over)
    : issue(`settings_${found.reason}`, `settings.${found.key}`);
}

function settingsRules(channels: Map<string, HealthProvider>) {
  const of = <T>(pick: (manifest: HealthProvider["manifest"]) => T) =>
    Object.fromEntries([...channels].map(([id, provider]) => [id, pick(provider.manifest)]));
  return {
    defaults: of((manifest): Defaults => manifest.providerDefault ?? {}),
    allowed: of((manifest) => manifest.settingsAllowed ?? {}),
    text: of(({ settingsText = {}, counting }) =>
      Object.fromEntries(Object.entries(settingsText).map(([key, rule]) => [key, { ...rule, counting }])),
    ),
  };
}

export const verdictOutput = z.object({
  valid: z.boolean(),
  channels: z.array(
    z.object({
      channel_id: z.string(),
      valid: z.boolean(),
      issues: z.array(
        z.object({
          code: z.string(),
          field: z.string(),
          part_index: z.number().int().optional(),
          limit: z.number().optional(),
          actual: z.number().optional(),
          media_id: z.string().optional(),
          fix_hint: z.string(),
        }),
      ),
      counts: z.array(
        z.object({
          field: z.string(),
          part_index: z.number().int().optional(),
          counted_length: z.number().int(),
          limit: z.number().optional(),
        }),
      ),
    }),
  ),
});

/**
 * The verdict of a request on a draft, for the validate call: nothing is written. A channel of another workspace is
 * as absent as an unknown one, and a medium that is not ready is reported, not refused.
 */
export async function verdictOf(
  tx: TenantTx,
  workspaceId: string,
  given: Draft,
  providers: Providers,
  asked: AskedTime & { mayEdit?: boolean } = {},
) {
  const channels = await providersOfChannels(
    tx,
    workspaceId,
    given,
    providers,
    () => new Refusal("not_found", "channel row not visible"),
  );
  // Judged as a create would write it. The AI answers a draft names can be looked up only for someone who may write;
  // anyone else is refused a create whatever it names.
  const marked = asked.mayEdit ? await withAiMarks(tx, workspaceId, given) : given;
  const draft = await withAltText(tx, workspaceId, marked);
  const ids = [...new Set(draft.variants.flatMap(sentMediaIds))];
  const ready = ids.length === 0 ? new Map() : await readyMediaOf(tx, workspaceId, ids);
  const rules = new Map([...channels].map(([id, provider]) => [id, provider.manifest]));
  const verdict = validatePostRequest(draft.variants, rules, ready);
  const { defaults, allowed, text } = settingsRules(channels);
  const settings = settingsIssues(draft, defaults, allowed, text);
  const code = await timeCode(tx, workspaceId, asked);
  const copies = await copyIssues(tx, workspaceId, draft.variants, channels, ready);
  const judged = verdict.channels.map((channel) => {
    const mine = settings.filter(
      (one) => draft.variants[one.variant]?.channel_id.toLowerCase() === channel.channel_id,
    );
    const cards = draft.variants.flatMap((variant) => {
      const refused = variant.channel_id.toLowerCase() === channel.channel_id && cardRefusal(variant, ready);
      return refused ? [issue("media_unavailable", "media", { media_id: refused.media_id })] : [];
    });
    const issues = [
      ...channel.issues,
      ...cards,
      ...(copies.get(channel.channel_id) ?? []),
      ...mine.map((one) => settingIssue(draft, one, text)),
      ...(code === undefined ? [] : [issue(code, "local_due")]),
    ];
    return { ...channel, valid: issues.length === 0, issues };
  });
  return { valid: judged.every((channel) => channel.valid), channels: judged };
}

export type ChannelFit = { ok: true; fitted?: true } | { ok: false; reason: string };

/** Whether one medium can go to a channel of this provider, refused for the reason a save would give. */
export function channelFit(
  medium: ReadyMedium,
  providers: Providers,
  providerId: string,
  stored?: StoredLimits,
): ChannelFit {
  const provider = providerOf(providers, providerId);
  if (!provider) return { ok: false, reason: "provider_unavailable" };
  if (provider.manifest.capabilities.length === 0) return { ok: false, reason: "capability_missing" };
  const rules = channelManifest(provider.manifest, stored);
  const fit = mediaFits({ ...asSent(medium, rules), count: 1 }, rules);
  if (!fit.ok) return { ok: false, reason: fit.reason };
  return fitProfile(medium, rules) === undefined ? { ok: true } : { ok: true, fitted: true };
}

// A medium the channel's rules refuse is refused here, not at publish.
function checkMediaRules(
  draft: Draft,
  media: Map<string, ReadyMedium>,
  channels: Map<string, HealthProvider>,
) {
  for (const variant of draft.variants) {
    const rules = channels.get(variant.channel_id.toLowerCase())?.manifest;
    for (const { media_id: id } of variant.media) {
      const medium = media.get(id.toLowerCase());
      if (!medium || !rules) continue;
      const fit = mediaFits({ ...asSent(medium, rules), count: variant.media.length }, rules);
      if (fit.ok) continue;
      throw unprocessable("media_unavailable", fit.reason, {
        channel_id: variant.channel_id.toLowerCase(),
        media_id: medium.id,
        ...(fit.reason === "too_many" ? { limit: rules.limits.mediaMaxCount?.value } : {}),
      });
    }
  }
}

function checkSettings(draft: Draft, rules: ReturnType<typeof settingsRules>): void {
  const issues = settingsIssues(draft, rules.defaults, rules.allowed, rules.text);
  const first = issues[0];
  if (!first) return;
  const reason = first.reason === "undeclared" ? "settings_undeclared" : "settings_type";
  const cut = issues.length > MAX_ISSUES;
  throw new Refusal("unprocessable_content", "draft refused: settings", {
    details: { reason, issues: issues.slice(0, MAX_ISSUES), ...(cut ? { truncated: true } : {}) },
  });
}

interface VariantIssue {
  variant: number;
  key: string;
  reason: string;
  /** The variables still in the text, for `variable_unresolved`. */
  names?: string[];
  /** The channel and the files or bytes it takes, for a `too_many` or `too_large` media issue. */
  channel_id?: string;
  limit?: number;
}

// The text and each part that still hold a `{{name}}`, which no provider is ever sent.
function variableIssues(variant: Variant, index: number): VariantIssue[] {
  const texts = [variant.text, ...variant.parts.map((part) => part.text)];
  return texts.flatMap((text, at): VariantIssue[] => {
    const names = unresolvedVariables(text);
    const key = at === 0 ? "text" : `parts.${at - 1}`;
    return names.length === 0 ? [] : [{ variant: index, key, reason: "variable_unresolved", names }];
  });
}

const refuseVariants = (issues: VariantIssue[]): Refusal =>
  new Refusal("unprocessable_content", "draft refused: variant", {
    details: {
      reason: "variant_invalid",
      issues: issues.slice(0, MAX_ISSUES),
      ...(issues.length > MAX_ISSUES ? { truncated: true } : {}),
    },
  });

// The codes about a variant's files together, which name the channel and its limit.
const SET_CODES: ReadonlySet<string> = new Set(["too_many", "too_large"]);

// What a provider refuses of one variant: the text it cannot hold, a post type it does not take, nothing to send and
// more media than it allows. A draft may hold all of these; scheduling may not.
function variantIssues(
  variant: Variant,
  index: number,
  manifest: HealthProvider["manifest"],
  known: ReadonlyMap<string, MediaFacts>,
): VariantIssue[] {
  const id = variant.channel_id.toLowerCase();
  // The same function the validate route answers with, so the rules about a set of files are asked here; a medium
  // that is still in the pipeline is accepted, so availability is left to the media check that follows.
  const verdict = validatePostRequest([variant], new Map([[id, manifest]]), known);
  return (verdict.channels[0]?.issues ?? [])
    .filter((found) => found.code !== "media_unavailable")
    .map((found): VariantIssue => {
      const key = found.part_index === undefined ? found.field : `parts.${found.part_index}`;
      const base = { variant: index, key, reason: found.code === "unsupported" ? "unsupported" : found.code };
      if (found.code === "variable_unresolved") {
        const text = found.part_index === undefined ? variant.text : variant.parts[found.part_index]?.text;
        return { ...base, names: unresolvedVariables(text ?? "") };
      }
      return SET_CODES.has(found.code)
        ? { ...base, channel_id: id, ...(found.limit === undefined ? {} : { limit: found.limit }) }
        : base;
    });
}

// A medium still in the pipeline is accepted: admission holds the target until it is ready. One that is rejected,
// deleted or not there is refused now.
const WAITABLE = ["uploaded", "scanning", "processing", "ready"];
// The usable media among `ids`: the facts of the copy that is sent once ready, else what is known of the file.
async function usableMedia(
  tx: TenantTx,
  workspaceId: string,
  ids: readonly string[],
): Promise<Map<string, MediaFacts>> {
  if (ids.length === 0) return new Map();
  const found = await tx.query<MediaFacts & { id: string }>(
    `SELECT id, coalesce(mime, '') AS mime, coalesce(byte_size, 0)::float8 AS bytes FROM app.media_assets
     WHERE workspace_id = $1 AND id = ANY ($2::uuid[]) AND state = ANY ($3::text[])`,
    [workspaceId, ids, WAITABLE],
  );
  const known = new Map<string, MediaFacts>(found.rows.map((row) => [row.id, row]));
  for (const [id, ready] of await readyMediaOf(tx, workspaceId, ids)) known.set(id, ready);
  return known;
}

/**
 * The strict form of the manifest's limits, then the media, for a draft about to be scheduled or to replace a
 * published one.
 */
export async function checkVariants(
  tx: TenantTx,
  workspaceId: string,
  draft: Draft,
  providers: Providers,
): Promise<void> {
  const channels = await providersOfChannels(tx, workspaceId, draft, providers);
  const ids = [...new Set(draft.variants.flatMap(sentMediaIds))];
  const known = await usableMedia(tx, workspaceId, ids);
  const issues = draft.variants.flatMap((variant, index) => {
    const manifest = channels.get(variant.channel_id.toLowerCase())?.manifest;
    return manifest ? variantIssues(variant, index, manifest, known) : [];
  });
  if (issues.length > 0) throw refuseVariants(issues);
  if (known.size !== ids.length) throw unprocessable("media_unavailable");
}

const STORED_VERSION = {
  current: "SELECT current_version_id AS id FROM app.posts WHERE workspace_id = $1 AND id = $2",
  published: `SELECT frozen_version_id AS id FROM app.post_variants
    WHERE workspace_id = $1 AND post_id = $2 AND published_at IS NOT NULL AND frozen_version_id IS NOT NULL
    ORDER BY published_at DESC, id LIMIT 1`,
} as const;

/**
 * Refuses a post whose stored text still holds a variable, as scheduling does: the current version of a template
 * post, or the version a published post went out with. A post with no such version is left to the caller's own refusal.
 */
export async function requireNoVariables(
  tx: TenantTx,
  workspaceId: string,
  postId: string,
  which: keyof typeof STORED_VERSION,
): Promise<void> {
  const found = await tx.query<{ id: string | null }>(STORED_VERSION[which], [workspaceId, postId]);
  const versionId = found.rows[0]?.id;
  if (versionId == null) return;
  const draft = await recordedDraft(tx, workspaceId, postId, versionId);
  const issues = draft.variants.flatMap((variant, index) => variableIssues(variant, index));
  if (issues.length > 0) throw refuseVariants(issues);
}

// A smaller copy that could not be made will never be: the post is refused now rather than left to miss its time.
async function requireFittedCopies(
  tx: TenantTx,
  workspaceId: string,
  versionId: string,
  wanted: ReadonlySet<string>,
): Promise<void> {
  const found = await tx.query<FailedCopy>(
    `SELECT r.item ->> 'channel_id' AS channel_id, r.item ->> 'locale' AS locale, f.media_id, d.error
       FROM app.post_versions AS v
       CROSS JOIN LATERAL jsonb_path_query(v.snapshot, '$.resolved.variants[*]') AS r (item)
       CROSS JOIN LATERAL jsonb_each_text(coalesce(r.item -> 'fit', '{}')) AS f (media_id, profile)
       JOIN app.media_derivatives AS d ON d.workspace_id = v.workspace_id AND d.media_id = f.media_id::uuid
        AND d.profile = f.profile AND d.state = 'failed'
      WHERE v.workspace_id = $1 AND v.id = $2`,
    [workspaceId, versionId],
  );
  const failed = found.rows.find((row) => wanted.has(targetOf(row)));
  if (!failed) return;
  const { channel_id, media_id, error } = failed;
  throw unprocessable("media_unavailable", error, { channel_id, media_id });
}

interface FailedCopy {
  channel_id: string;
  locale: string | null;
  media_id: string;
  error: RejectReason;
}

// What validate says of the copies a save of this draft would name and that will never be made.
async function copyIssues(
  tx: TenantTx,
  workspaceId: string,
  variants: readonly Variant[],
  channels: ReadonlyMap<string, HealthProvider>,
  ready: ReadonlyMap<string, ReadyMedium>,
): Promise<Map<string, Issue[]>> {
  const wanted = variants.flatMap((variant) => {
    const channel_id = variant.channel_id.toLowerCase();
    const { fit = {} } = fitsOf(variant, ready, channels.get(channel_id)?.manifest);
    return Object.entries(fit).map(([media_id, profile]) => ({ channel_id, media_id, profile }));
  });
  const out = new Map<string, Issue[]>();
  if (wanted.length === 0) return out;
  const found = await tx.query<{ channel_id: string; media_id: string }>(
    `SELECT f.channel_id, f.media_id FROM jsonb_to_recordset($2::jsonb) AS f (channel_id text, media_id uuid, profile text)
       JOIN app.media_derivatives AS d ON d.workspace_id = $1 AND d.media_id = f.media_id
        AND d.profile = f.profile AND d.state = 'failed'`,
    [workspaceId, JSON.stringify(wanted)],
  );
  for (const { channel_id, media_id } of found.rows) {
    const more = issue("media_unavailable", "media", { media_id });
    out.set(channel_id, [...(out.get(channel_id) ?? []), more]);
  }
  return out;
}

/**
 * The checks that only scheduling makes, for the targets it names (all of the post's when none are named). The draft
 * is the one the post is at now; its version id is returned so the write can refuse if the post has moved on.
 */
export async function checkForSchedule(
  tx: TenantTx,
  workspaceId: string,
  postId: string,
  variantIds: readonly string[] | undefined,
  providers: Providers,
): Promise<string> {
  const found = await tx.query<{ version_id: string; draft: unknown }>(
    `SELECT v.id AS version_id, v.snapshot -> 'draft' AS draft FROM app.posts AS p
       JOIN app.post_versions AS v ON v.workspace_id = p.workspace_id AND v.id = p.current_version_id
      WHERE p.workspace_id = $1 AND p.id = $2`,
    [workspaceId, postId],
  );
  const parsed = draftSchema.safeParse(found.rows[0]?.draft);
  if (!parsed.success || found.rows[0] === undefined) throw unprocessable("draft_invalid");
  const named = await tx.query<{ channel_id: string; locale: string | null }>(
    `SELECT channel_id, locale FROM app.post_variants
      WHERE workspace_id = $1 AND post_id = $2 AND ($3::uuid[] IS NULL OR id = ANY ($3::uuid[]))`,
    [workspaceId, postId, variantIds ?? null],
  );
  const wanted = new Set(named.rows.map(targetOf));
  const draft: Draft = { variants: parsed.data.variants.filter((variant) => wanted.has(targetOf(variant))) };
  await checkVariants(tx, workspaceId, draft, providers);
  await requireFittedCopies(tx, workspaceId, found.rows[0].version_id, wanted);
  return found.rows[0].version_id;
}

// The draft a recorded version holds. One that the document check no longer takes (a bound tightened since) is refused
// like a draft that no longer resolves.
export async function recordedDraft(
  tx: TenantTx,
  workspaceId: string,
  postId: string,
  versionId: string,
): Promise<Draft> {
  const found = await tx.query(
    "SELECT snapshot -> 'draft' AS draft FROM app.post_versions WHERE workspace_id = $1 AND post_id = $2 AND id = $3",
    [workspaceId, postId, versionId],
  );
  if (!found.rows[0]) throw new Refusal("not_found", "version row not visible");
  const draft = draftSchema.safeParse(found.rows[0].draft);
  if (!draft.success) throw unprocessable("draft_invalid");
  return draft.data;
}

/** The long-to-short links of each target, by `targetOf`. */
export type ShortUrls = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** The distinct links of each target's text and parts as a provider receives them, after the mention render. */
export async function renderedLinks(
  tx: TenantTx,
  workspaceId: string,
  draft: Draft,
  providers: Providers,
): Promise<Map<string, string[]>> {
  const channels = await providersOfChannels(tx, workspaceId, draft, providers);
  return new Map(
    draft.variants.map((variant) => {
      const syntax = channels.get(variant.channel_id.toLowerCase())?.manifest.mentionSyntax;
      const texts = [variant.text, ...variant.parts.map((part) => part.text)];
      const found = texts.flatMap((text) => findUrls(renderMentions(text, syntax)).map((one) => one.url));
      return [targetOf(variant), [...new Set(found)]];
    }),
  );
}

// The copies this channel is sent in place of files over its limits.
function fitsOf(
  variant: Variant,
  ready: ReadonlyMap<string, ReadyMedium>,
  manifest: HealthProvider["manifest"] | undefined,
): { fit?: Record<string, string> } {
  const rules = variant.card?.image ? CARD_IMAGE_RULES : manifest;
  const fits = sentMediaIds(variant).flatMap((id) => {
    const medium = ready.get(id);
    const profile = medium && rules ? fitProfile(medium, rules) : undefined;
    return medium && profile ? [[medium.id, profile] as const] : [];
  });
  return fits.length === 0 ? {} : { fit: Object.fromEntries(fits) };
}

// A person may take the AI mark off a text; a key, an app and an agent may not.
async function refuseMachineClearing(tx: TenantTx, draft: Draft): Promise<void> {
  if (!draft.variants.some((variant) => variant.ai_assisted?.generation_ids.length === 0)) return;
  const found = await tx.query<{ kind: string }>("SELECT app.principal_kind() AS kind");
  if (found.rows[0]?.kind === "user") return;
  throw new Refusal("forbidden", "draft refused: a machine may not take the AI mark off", {
    details: { reason: "ai_mark_needs_person" },
  });
}

// The answers a variant names. Where it names none, it keeps those of the channel's version it comes from; a version
// whose language is new there takes those of the channel.
function namedIds(variant: Variant, source: readonly Variant[]): string[] {
  if (variant.ai_assisted) return [...new Set(variant.ai_assisted.generation_ids)];
  const same = source.filter((one) => targetOf(one) === targetOf(variant));
  const channel = variant.channel_id.toLowerCase();
  const from = same.length > 0 ? same : source.filter((one) => one.channel_id.toLowerCase() === channel);
  const ids = from.flatMap((one) => one.ai_assisted?.generation_ids ?? []);
  // A variant holds at most 100.
  return [...new Set(ids)].slice(0, 100);
}

const textsOf = (variant: Variant) => [variant.text, ...variant.parts.map((part) => part.text)];

// The marked variant of the source that holds exactly these texts, the same channel's before another's.
function unchangedFrom(variant: Variant, source: readonly Variant[]) {
  const texts = JSON.stringify(textsOf(variant));
  const same = source.filter((one) => one.ai_assisted && JSON.stringify(textsOf(one)) === texts);
  const found = same.find((one) => targetOf(one) === targetOf(variant)) ?? same[0];
  return found?.ai_assisted;
}

async function markedVariant(
  tx: TenantTx,
  workspaceId: string,
  variant: Variant,
  source: readonly Variant[],
  trusted: ReadonlySet<string>,
): Promise<Variant> {
  const { ai_assisted: _sent, ...plain } = variant;
  const ids = namedIds(variant, source);
  if (ids.length === 0) return plain;
  const facts = await callDefiner<{ known: string[]; every_part: boolean }>(
    tx,
    "SELECT * FROM app.ai_generation_facts($1, $2::text[], $3::uuid[])",
    [workspaceId, textsOf(variant), ids],
  );
  if (!ids.every((id) => trusted.has(id) || facts.known.includes(id))) {
    throw unprocessable("ai_generation_unknown");
  }
  const before = unchangedFrom(variant, source);
  const mark = provenanceOf({
    ids,
    everyPart: facts.every_part,
    unchanged: before !== undefined,
    source: before && { level: before.level ?? "some", generation_ids: before.generation_ids },
  });
  return mark ? { ...plain, ai_assisted: mark } : plain;
}

/**
 * The draft with the AI mark of each variant worked out again, whatever level was sent. An id is taken where `source`,
 * the version or template the draft comes from, holds it, or where the workspace still keeps the answer.
 */
export async function withAiMarks(
  tx: TenantTx,
  workspaceId: string,
  draft: Draft,
  source?: Draft,
): Promise<Draft> {
  await refuseMachineClearing(tx, draft);
  const from = source?.variants ?? [];
  const trusted = new Set(from.flatMap((variant) => variant.ai_assisted?.generation_ids ?? []));
  const variants: Variant[] = [];
  for (const variant of draft.variants) {
    variants.push(await markedVariant(tx, workspaceId, variant, from, trusted));
  }
  return { ...draft, variants };
}

// The draft of the version a post is at. One the document check no longer takes gives nothing to trust.
async function currentDraft(tx: TenantTx, workspaceId: string, postId: string): Promise<Draft | undefined> {
  const found = await tx.query<{ draft: unknown }>(
    `SELECT v.snapshot -> 'draft' AS draft FROM app.posts AS p
       JOIN app.post_versions AS v ON v.workspace_id = p.workspace_id AND v.id = p.current_version_id
     WHERE p.workspace_id = $1 AND p.id = $2`,
    [workspaceId, postId],
  );
  return draftSchema.safeParse(found.rows[0]?.draft).data;
}

export async function resolveDraft(
  tx: TenantTx,
  workspaceId: string,
  given: Draft,
  providers: Providers,
  now: Date,
  // `postId` is the post the draft is written over, whose uses keep a left-out alt text. `source` is where the draft
  // comes from when that is not the post's present version, so its AI marks are trusted.
  { shortUrls, postId, source }: { shortUrls?: ShortUrls; postId?: string; source?: Draft } = {},
) {
  const channels = await providersOfChannels(tx, workspaceId, given, providers);
  const from = source ?? (postId === undefined ? undefined : await currentDraft(tx, workspaceId, postId));
  const marked = await withAiMarks(tx, workspaceId, given, from);
  const draft = await withAltText(tx, workspaceId, marked, postId);
  // A provider that declares no capability at all (its publishing has not shipped) can take no post.
  if ([...channels.values()].some((provider) => provider.manifest.capabilities.length === 0)) {
    throw unprocessable("capability_missing");
  }
  for (const variant of draft.variants) {
    const provider = channels.get(variant.channel_id.toLowerCase());
    if (!provider || !supportsVariant(variant, provider.manifest))
      throw unprocessable("post_type_unsupported");
  }
  const ready = await readyMedia(tx, workspaceId, draft);
  checkMediaRules(draft, ready, channels);
  const media = Object.fromEntries([...ready.values()].map((medium) => [medium.id, medium.sha256]));
  const rules = settingsRules(channels);
  checkSettings(draft, rules);
  const { defaults } = rules;
  const resolved: Resolved = {
    variants: draft.variants.map((variant) => {
      const manifest = channels.get(variant.channel_id.toLowerCase())?.manifest;
      const shorts = shortUrls?.get(targetOf(variant));
      const render = (source: string) => {
        const rendered = renderMentions(source, manifest?.mentionSyntax);
        return manifest && shorts ? shortenText(manifest.counting, rendered, shorts) : rendered;
      };
      const text = render(variant.text);
      const parts = variant.parts.map((part) => ({ text: render(part.text) }));
      const partsDiffer = parts.some((part, at) => part.text !== variant.parts[at]?.text);
      return {
        channel_id: variant.channel_id.toLowerCase(),
        locale: variant.locale,
        settings: { ...defaults[variant.channel_id.toLowerCase()], ...variant.settings },
        // Written only where a mention changed the text, so a post with none carries no second copy of it.
        ...(text === variant.text ? {} : { text }),
        ...(partsDiffer ? { parts } : {}),
        ...fitsOf(variant, ready, manifest),
        ...(variant.card ? { card: variant.card } : {}),
        ...(variant.ai_assisted ? { ai_assisted: variant.ai_assisted } : {}),
      };
    }),
    media,
    manifestDigest: Object.fromEntries(
      [...channels].map(([id, provider]) => [id, snapshotOf(provider.manifest, now).settingsDigest]),
    ),
  };
  const built = buildSnapshot(draft, resolved);
  if (!built.ok) throw unprocessable(built.code);
  return { snapshot: built.snapshot, hash: snapshotHash(built.snapshot) };
}
