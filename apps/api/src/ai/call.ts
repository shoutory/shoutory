import { randomUUID } from "node:crypto";
import { type AiEnvelope, buildEnvelope } from "@shoutory/ai/envelope";
import type { FetchFor } from "@shoutory/ai/key-use";
import { cleanOutput, type OutputState, type OutputTarget, outputState } from "@shoutory/ai/output";
import {
  AI_PURPOSES,
  AiError,
  type AiProvider,
  type AiProviderKind,
  type AiTextResult,
} from "@shoutory/core/ai";
import { type CallEstimate, estimateCall } from "@shoutory/core/ai/estimate";
import type { KeyProvider } from "@shoutory/core/keys";
import { type TenantCtx, withTenant } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import type { Logger } from "../logging/logger.js";
import { failed, measured, type OpenCall, settle } from "./call-settlement.js";
import { AiCallRefused, type CallToStart, chosenModel, profileOf, startCall } from "./call-start.js";
import { heldKey, resolveAiKey } from "./resolve.js";

// The one road to a model: it takes a purpose and data, counts the call before it leaves and settles it once.

/** The time and size limits the `fetch` of a call is built with. */
export const AI_CALL_LIMITS = { timeoutMs: 120_000, maxBytes: 1_048_576 } as const;

export interface AiCallDeps {
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  readonly fetchFor: FetchFor;
  readonly logger: Logger;
}

const wantedData = z.object({
  workspaceId: z.uuid(),
  purpose: z.enum(AI_PURPOSES),
  /** For a translation, and only for one. */
  target: z.enum(["ar", "en"]).optional(),
  /** For a task that writes to a length, and only for one. */
  limit: z.number().int().positive().optional(),
  /** For a post fitted to one channel, and only for one. */
  style: z.enum(["short", "long"]).optional(),
  /** Named by a caller that writes the call's id down before the call starts. */
  callId: z.uuid().optional(),
  data: z
    .array(
      z.object({ source: z.enum(["user", "brand", "inbound", "feed", "fetched", "tool"]), text: z.string() }),
    )
    .min(1),
});

export interface AiCallWanted extends z.input<typeof wantedData> {
  readonly principal: TenantCtx;
  /** The networks the answer is for; over the limit of one it is not complete. */
  readonly targets?: readonly OutputTarget[];
  /** The workspace's words to avoid; the answer names those it holds. */
  readonly bannedWords?: readonly string[];
  readonly signal?: AbortSignal | undefined;
  /** The writing request whose row already names `callId`; the answer is kept there. */
  readonly claim?: { readonly requestId: string } | undefined;
  /** The most the person was shown this may cost; a call that would reserve more does not start. */
  readonly maxReserve?: number | undefined;
}

export interface AiCallAnswer {
  readonly callId: string;
  readonly text: string;
  readonly newLinks: readonly string[];
  readonly bannedWords: readonly string[];
  readonly moderation: "local";
  readonly state: OutputState;
  readonly finishReason: string;
  readonly usage: AiTextResult["usage"];
  readonly model: string;
  readonly providerResponseId: string | null;
  readonly keySource: "workspace" | "org" | "managed";
}

interface Prepared {
  readonly call: OpenCall;
  readonly client: AiProvider;
  readonly keySource: AiCallAnswer["keySource"];
  readonly model: string;
  readonly envelope: AiEnvelope;
  readonly estimate: CallEstimate;
  readonly profile: Awaited<ReturnType<typeof profileOf>>;
  /** The stored key the call goes out with. */
  readonly stored: { readonly workspaceId: string; readonly keyId: string; readonly generation: number };
}

// A start that fails for another reason than the database's own refusal may still have been committed. Nothing has
// been sent, so it is released.
async function counted(call: OpenCall, start: CallToStart): Promise<void> {
  try {
    await startCall(call.pool, call.principal, start);
  } catch (error) {
    if (!(error instanceof AiCallRefused || error instanceof Refusal)) {
      await settle(call, { release: "aborted" });
    }
    throw error;
  }
}

// What a call would send.
function envelopeOf(wanted: AiCallWanted) {
  const parsed = wantedData.safeParse(wanted);
  if (!parsed.success) throw new AiError("refused_input", undefined, "", true);
  const { purpose, target, limit, style, data } = parsed.data;
  return { parsed: parsed.data, envelope: buildEnvelope({ purpose, target, limit, style, data }) };
}

// What a call would send and to which model: no key is read and nothing is counted.
async function composed(deps: AiCallDeps, wanted: AiCallWanted) {
  const { parsed, envelope } = envelopeOf(wanted);
  const { workspaceId, purpose } = parsed;
  const choice = await chosenModel(deps.pool, wanted.principal, workspaceId);
  const hostEntry = choice.hostEntryId === null ? {} : { hostEntryId: choice.hostEntryId };
  const keyWanted = { principal: wanted.principal, workspaceId, kind: choice.kind, ...hostEntry };
  return { workspaceId, purpose, choice, envelope, keyWanted, callId: parsed.callId };
}

export interface AiCallEstimate {
  /** The most each call can cost, in the order they were asked. */
  readonly reserves: readonly number[];
  readonly provider: AiProviderKind;
  readonly model: string;
  readonly keySource: AiCallAnswer["keySource"];
}

/**
 * What a run of each of these requests would reserve. They are of one person in one workspace, so the model and the
 * key are looked up once. It starts nothing and opens no key.
 */
export async function estimateModelCalls(
  deps: AiCallDeps,
  wanted: readonly [AiCallWanted, ...AiCallWanted[]],
): Promise<AiCallEstimate> {
  const [first, ...rest] = wanted;
  const { choice, envelope, keyWanted } = await composed(deps, first);
  const held = await heldKey(deps, keyWanted);
  if (!held) throw new AiCallRefused("ai_no_key");
  const profile = await profileOf(deps.pool, first.principal, choice);
  const envelopes = [envelope, ...rest.map((one) => envelopeOf(one).envelope)];
  const reserves = envelopes.map((one) => estimateCall(profile, one).reserve);
  return { reserves, provider: choice.kind, model: choice.model, keySource: held.scope };
}

// Everything up to the start, in the order that opens no key for a request that cannot be sent.
async function prepare(deps: AiCallDeps, wanted: AiCallWanted): Promise<Prepared> {
  const { principal, signal } = wanted;
  const { workspaceId, purpose, choice, envelope, keyWanted, ...named } = await composed(deps, wanted);
  const key = await resolveAiKey(deps, keyWanted);
  // A stored key: a key source is not asked here.
  if (!key?.credentialId || key.generation === null) throw new AiCallRefused("ai_no_key");
  const profile = await profileOf(deps.pool, principal, choice);
  const estimate = estimateCall(profile, envelope);
  if (estimate.reserve > (wanted.maxReserve ?? Number.POSITIVE_INFINITY)) {
    throw new AiCallRefused("ai_price_changed");
  }
  if (signal?.aborted) throw new AiError("aborted", undefined, "", true);
  const callId = named.callId ?? randomUUID();
  const requestId = wanted.claim?.requestId;
  const claim = requestId === undefined ? undefined : { workspaceId, requestId };
  const call = { pool: deps.pool, logger: deps.logger, principal, callId, claim };
  await counted(call, {
    requestId: requestId ?? null,
    callId,
    workspaceId,
    credentialId: key.credentialId,
    generation: key.generation,
    choice,
    purpose,
    profileId: profile.id,
    reserve: estimate.reserve,
  });
  const { client, keySource } = key;
  const stored = { workspaceId, keyId: key.credentialId, generation: key.generation };
  return { call, client, keySource, model: choice.model, envelope, estimate, profile, stored };
}

// The provider no longer takes the key, so those who manage the workspace's settings are told. Whoever asked is told
// the same whether or not that works, and the error names no key.
async function keyRefused(deps: AiCallDeps, { call, stored }: Prepared): Promise<void> {
  try {
    await withTenant(deps.pool, call.principal, (tx) =>
      tx.query("SELECT app.ai_key_failing($1, $2, $3)", [
        stored.workspaceId,
        stored.keyId,
        stored.generation,
      ]),
    );
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    deps.logger.warn({ callId: call.callId, code }, "ai_key_notice_failed");
  }
}

// The answer's text, cleaned against the person's own words.
function cleaned(wanted: AiCallWanted, text: string) {
  const own = wanted.data.filter((one) => one.source === "user").map((one) => one.text);
  return cleanOutput(text, own.join("\n"), wanted.bannedWords);
}

// Outside any transaction, and once: whatever happens is settled, and no second request is made.
async function send(deps: AiCallDeps, ready: Prepared, wanted: AiCallWanted) {
  const { call, envelope, estimate, model } = ready;
  const { signal } = wanted;
  const started = performance.now();
  const line = () => ({ callId: call.callId, model, latencyMs: Math.round(performance.now() - started) });
  try {
    const result = await ready.client.generateText({
      model,
      instruction: envelope.instruction,
      body: envelope.body,
      maxOutputTokens: estimate.maxOutputTokens,
      ...(signal ? { signal } : {}),
    });
    const settlement = measured(ready.profile, estimate, result);
    const output = cleaned(wanted, result.text).text;
    const kept = await settle(call, settlement, { output, finishReason: result.finishReason });
    deps.logger.info(
      { ...line(), inputTokens: settlement.inputTokens, outputTokens: settlement.outputTokens },
      "ai_call",
    );
    return { result, kept };
  } catch (error) {
    await settle(call, failed(estimate, error));
    // The provider's own words can quote the prompt, so they end here.
    const known = error instanceof AiError ? error : new AiError("bad_answer", undefined, "");
    deps.logger.warn({ ...line(), errorClass: known.errorClass }, "ai_call_failed");
    // Only 401 is about the key: a 403 may refuse a model or a region.
    if (known.status === 401) await keyRefused(deps, ready);
    throw new AiError(known.errorClass, known.status, "", known.nothingSent);
  }
}

export async function callModel(deps: AiCallDeps, wanted: AiCallWanted): Promise<AiCallAnswer> {
  const ready = await prepare(deps, wanted);
  const { result, kept } = await send(deps, ready, wanted);
  if (!kept) {
    throw new Refusal("conflict", "the answer was not kept", { details: { reason: "ai_answer_lost" } });
  }
  const answer = cleaned(wanted, result.text);
  return {
    callId: ready.call.callId,
    ...answer,
    state: outputState(answer.text, result.finishReason, wanted.targets ?? []),
    finishReason: result.finishReason,
    usage: result.usage,
    model: ready.model,
    providerResponseId: result.providerResponseId,
    keySource: ready.keySource,
  };
}
