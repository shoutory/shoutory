import { createHash } from "node:crypto";
import type { OutputTarget } from "@shoutory/ai/output";
import { AI_INPUT_LIMITS, AI_PURPOSES } from "@shoutory/core/ai";
import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import { type CountingRule, countText } from "@shoutory/core/counting";
import { flags } from "@shoutory/core/flags";
import type { TenantTx } from "@shoutory/db/context";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { z } from "zod";
import type { AiCallWanted } from "../../ai/call.js";
import { channelManifest, storedLimitsOf } from "../../channels/stored-limits.js";
import { readWorkspaceContext } from "../../context/workspace-context.js";
import { Refusal } from "../../errors/refusal.js";
import { loadFlags } from "../../flags/load.js";

// What a person asked the writing assistant, and everything a model call of it needs, read in one transaction.

const uuid = z.uuid().transform((id) => id.toLowerCase());
const LANGUAGES = ["ar", "en"] as const;
const textFields = {
  // Over the cap of a request the envelope refuses with words of its own; this only bounds the input.
  text: z
    .string()
    .min(1)
    .max(AI_INPUT_LIMITS.body * 2),
  /** The channels that take the text. */
  channel_ids: z.array(uuid).max(100),
};
const namesItsLanguage = (body: { action: string; language?: string | undefined }) =>
  (body.action === "translate") === (body.language !== undefined);
const LANGUAGE_RULE = {
  path: ["language"],
  message: "a translation, and only a translation, has a language",
};

// The price is asked of a text, not of an action: only here is it known which instruction is the longest.
export const estimateBody = z.strictObject(textFields);
export const runBody = z
  .strictObject({
    request_id: uuid,
    action: z.enum(AI_PURPOSES),
    language: z.enum(LANGUAGES).optional(),
    ...textFields,
    /** The figure the person was shown, in credits. It is no part of what makes two requests the same. */
    max_cost: z.int().min(0),
  })
  .refine(namesItsLanguage, LANGUAGE_RULE);

export type Asked = Omit<z.infer<typeof runBody>, "request_id" | "max_cost">;

export interface Networks {
  readonly [providerId: string]: { readonly manifest: Manifest };
}

export async function assertWritingOn(tx: TenantTx, scope: AuthorizedScope): Promise<void> {
  const { snapshot } = await loadFlags(tx);
  const { organizationId, workspaceId } = scope;
  const reach = { snapshot, organizationId, workspaceId };
  if (flags.isOn(reach, "ai-writing")) return;
  throw new Refusal("conflict", "the writing assistant is off", { details: { reason: "ai_writing_off" } });
}

// Asked before the price only: a run is refused by the start of its call, under the settings row's lock.
export async function assertAiOn(tx: TenantTx, workspaceId: string): Promise<void> {
  const found = await tx.query<{ ai_enabled: boolean }>(
    "SELECT ai_enabled FROM app.workspace_ai_settings WHERE workspace_id = $1",
    [workspaceId],
  );
  // No row yet is no model chosen, which the estimate refuses by that name.
  if (found.rows[0]?.ai_enabled !== false) return;
  throw new Refusal("conflict", "AI is off", { details: { reason: "ai_off" } });
}

interface Bound {
  readonly id: string;
  readonly counting: CountingRule;
  readonly textLength: number | undefined;
  readonly textBytes: number | undefined;
}

// The limits of each channel named; one the workspace does not have answers as one that is not there.
async function boundsOf(
  tx: TenantTx,
  workspaceId: string,
  ids: readonly string[],
  networks: Networks,
): Promise<Bound[]> {
  const found = await tx.query<{ id: string; provider_id: string }>(
    "SELECT id, provider_id FROM app.channels WHERE workspace_id = $1 AND id = ANY ($2::uuid[])",
    [workspaceId, ids],
  );
  if (found.rows.length !== ids.length) throw new Refusal("not_found", "channel not found");
  const stored = await storedLimitsOf(tx, workspaceId, ids);
  return found.rows.flatMap(({ id, provider_id }) => {
    const network = Object.hasOwn(networks, provider_id) ? networks[provider_id] : undefined;
    if (!network) return [];
    const { counting, limits } = channelManifest(network.manifest, stored.get(id));
    return [{ id, counting, textLength: limits.textLength?.value, textBytes: limits.textBytes?.value }];
  });
}

type Count = (rule: CountingRule) => number;

// Each way of counting reads a request's text once, however many channels and actions ask.
function counterOf(text: string): Count {
  const known = new Map<string, number>();
  return (rule) => {
    const key = JSON.stringify(rule);
    const found = known.get(key) ?? countText(rule, text);
    known.set(key, found);
    return found;
  };
}

/** A longer text is refused before it is counted: counting it is work, and no call could carry it. */
export function assertFits(text: string): void {
  if (text.length <= AI_INPUT_LIMITS.body) return;
  throw new Refusal("unprocessable_content", "the text is too long", {
    details: { reason: "ai_text_too_long" },
  });
}

// The characters of this text's own kind that fit a channel: a network that counts bytes, or a letter as two, holds
// fewer of them than its number says.
function roomsOf({ counting, textLength, textBytes }: Bound, count: Count): number[] {
  const characters = count({ unit: "graphemes" });
  const roomIn = (rule: CountingRule, limit: number) =>
    Math.floor(limit / Math.max(1, count(rule) / characters));
  return [
    ...(textLength === undefined ? [] : [roomIn(counting, textLength)]),
    ...(textBytes === undefined ? [] : [roomIn({ unit: "bytes" }, textBytes)]),
  ];
}

const targetsOf = (bounds: readonly Bound[]): OutputTarget[] =>
  bounds.flatMap(({ counting, textLength, textBytes }) => [
    ...(textLength === undefined ? [] : [{ counting, maxLength: textLength }]),
    ...(textBytes === undefined ? [] : [{ counting: { unit: "bytes" as const }, maxLength: textBytes }]),
  ]);

const unfit = (message: string) => new Refusal("unprocessable_content", message);

// Only a task that writes to a length is told one: the strictest of the channels it is for.
function limitOf(asked: Asked, bounds: readonly Bound[], count: Count): number | undefined {
  if (asked.action === "adapt" && asked.channel_ids.length !== 1) throw unfit("one channel is fitted");
  if (asked.action !== "adapt" && asked.action !== "shorten") return undefined;
  const rooms = bounds.flatMap((bound) => roomsOf(bound, count));
  if (rooms.length === 0) throw unfit("no channel states a length");
  return Math.max(1, Math.min(...rooms));
}

// Up to this many characters a channel holds a short post.
const SHORT_POST = 500;

// A fitted post is also told how to be written, by what its one channel states that a post may hold.
function styleOf(asked: Asked, bounds: readonly Bound[]): "short" | "long" | undefined {
  if (asked.action !== "adapt") return undefined;
  const holds = bounds[0]?.textLength;
  if (holds === undefined) throw unfit("the channel states no length");
  return holds <= SHORT_POST ? "short" : "long";
}

export type WritingCall = Pick<
  AiCallWanted,
  "workspaceId" | "purpose" | "target" | "limit" | "style" | "data" | "targets" | "bannedWords"
>;

interface Brand {
  readonly blocks: readonly string[];
  readonly words: readonly string[];
}

async function brandOf(tx: TenantTx, scope: AuthorizedScope): Promise<Brand> {
  const parts = new Set(["notes", "brand_kit"] as const);
  const { notes, brand_kit: kit } = await readWorkspaceContext(tx, scope, new Date(), parts, {});
  const words = kit?.banned_words ?? [];
  const blocks = [notes?.text ?? "", words.length ? `Words to avoid: ${words.join(", ")}` : ""];
  return { blocks: blocks.filter((text) => text !== ""), words };
}

function composedCall(
  workspaceId: string,
  asked: Asked,
  bounds: readonly Bound[],
  brand: Brand,
  count: Count,
): WritingCall {
  return {
    workspaceId,
    purpose: asked.action,
    target: asked.language,
    limit: limitOf(asked, bounds, count),
    style: styleOf(asked, bounds),
    data: [
      { source: "user", text: asked.text },
      ...brand.blocks.map((text) => ({ source: "brand" as const, text })),
    ],
    targets: targetsOf(bounds),
    bannedWords: brand.words,
  };
}

/**
 * The call a request makes: the workspace's notes and words to avoid go as brand data, never as instructions. It
 * refuses a channel that is not the workspace's before anything is written.
 */
export async function writingCall(
  tx: TenantTx,
  scope: AuthorizedScope,
  networks: Networks,
  asked: Asked,
): Promise<WritingCall> {
  const ids = [...new Set(asked.channel_ids)];
  const bounds = await boundsOf(tx, scope.workspaceId, ids, networks);
  const brand = await brandOf(tx, scope);
  return composedCall(scope.workspaceId, asked, bounds, brand, counterOf(asked.text));
}

// Channels that state the same are fitted by the same call.
const distinct = (bounds: readonly Bound[]): Bound[] => [
  ...new Map(
    bounds.map((one) => [JSON.stringify([one.counting, one.textLength, one.textBytes]), one]),
  ).values(),
];

/**
 * Every call a run of this text could make: each action on the text as it is, a translation in each language, and a
 * post fitted to each channel that states a length.
 */
export async function possibleCalls(
  tx: TenantTx,
  scope: AuthorizedScope,
  networks: Networks,
  wanted: z.infer<typeof estimateBody>,
): Promise<{ readonly each: WritingCall[]; readonly fitted: WritingCall[] }> {
  const { text } = wanted;
  const ids = [...new Set(wanted.channel_ids)];
  const bounds = await boundsOf(tx, scope.workspaceId, ids, networks);
  const brand = await brandOf(tx, scope);
  const count = counterOf(text);
  const hasLength = bounds.some((one) => one.textLength !== undefined || one.textBytes !== undefined);
  const each = AI_PURPOSES.flatMap((action) => {
    if (action === "adapt" || (action === "shorten" && !hasLength)) return [];
    const languages = action === "translate" ? LANGUAGES : [undefined];
    return languages.map((language) => {
      const asked = { action, language, text, channel_ids: ids };
      return composedCall(scope.workspaceId, asked, bounds, brand, count);
    });
  });
  const fitted = distinct(bounds.filter((bound) => bound.textLength !== undefined)).map((bound) => {
    const asked = { action: "adapt" as const, text, channel_ids: [bound.id] };
    return composedCall(scope.workspaceId, asked, [bound], brand, count);
  });
  return { each, fitted };
}

/** What makes a repeat the same request: what the person sent, not what the workspace holds meanwhile. */
export const promptHash = (asked: Asked): Buffer =>
  createHash("sha256")
    .update(
      JSON.stringify([
        asked.action,
        asked.text,
        asked.language ?? null,
        [...new Set(asked.channel_ids)].sort(),
      ]),
    )
    .digest();
