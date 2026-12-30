import { randomUUID } from "node:crypto";
import { type AiEnvelope, buildEnvelope } from "@shoutory/ai/envelope";
import type { FetchFor } from "@shoutory/ai/key-use";
import { cleanOutput, type OutputState, type OutputTarget, outputState } from "@shoutory/ai/output";
import { AiError, type AiProvider, type AiTextResult } from "@shoutory/core/ai";
import { type CallEstimate, estimateCall } from "@shoutory/core/ai/estimate";
import type { KeyProvider } from "@shoutory/core/keys";
import type { TenantCtx } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import type { Logger } from "../logging/logger.js";
import { failed, measured, type OpenCall, settle } from "./call-settlement.js";
import { AiCallRefused, type CallToStart, chosenModel, profileOf, startCall } from "./call-start.js";
import { resolveAiKey } from "./resolve.js";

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
  purpose: z.enum(["rewrite", "translate"]),
  /** For a translation, and only for one. */
  target: z.enum(["ar", "en"]).optional(),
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
  readonly signal?: AbortSignal | undefined;
}

export interface AiCallAnswer {
  readonly callId: string;
  readonly text: string;
  readonly newLinks: readonly string[];
  readonly moderation: "none";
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

// Everything up to the start, in the order that opens no key for a request that cannot be sent.
async function prepare(deps: AiCallDeps, wanted: AiCallWanted): Promise<Prepared> {
  const { principal, signal } = wanted;
  const parsed = wantedData.safeParse(wanted);
  if (!parsed.success) throw new AiError("refused_input", undefined, "", true);
  const { workspaceId, purpose, target, data } = parsed.data;
  const choice = await chosenModel(deps.pool, principal, workspaceId);
  const envelope = buildEnvelope({ purpose, target, data });
  const hostEntry = choice.hostEntryId === null ? {} : { hostEntryId: choice.hostEntryId };
  const key = await resolveAiKey(deps, { principal, workspaceId, kind: choice.kind, ...hostEntry });
  // A stored key: a key source is not asked here.
  if (!key?.credentialId || key.generation === null) throw new AiCallRefused("ai_no_key");
  const profile = await profileOf(deps.pool, principal, choice);
  const estimate = estimateCall(profile, envelope);
  if (signal?.aborted) throw new AiError("aborted", undefined, "", true);
  const callId = randomUUID();
  const call = { pool: deps.pool, logger: deps.logger, principal, callId };
  await counted(call, {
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
  return { call, client, keySource, model: choice.model, envelope, estimate, profile };
}

// Outside any transaction, and once: whatever happens is settled, and no second request is made.
async function send(
  deps: AiCallDeps,
  ready: Prepared,
  signal: AbortSignal | undefined,
): Promise<AiTextResult> {
  const { call, envelope, estimate, model } = ready;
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
    await settle(call, settlement);
    deps.logger.info(
      { ...line(), inputTokens: settlement.inputTokens, outputTokens: settlement.outputTokens },
      "ai_call",
    );
    return result;
  } catch (error) {
    await settle(call, failed(estimate, error));
    // The provider's own words can quote the prompt, so they end here.
    const known = error instanceof AiError ? error : new AiError("bad_answer", undefined, "");
    deps.logger.warn({ ...line(), errorClass: known.errorClass }, "ai_call_failed");
    throw new AiError(known.errorClass, known.status, "", known.nothingSent);
  }
}

export async function callModel(deps: AiCallDeps, wanted: AiCallWanted): Promise<AiCallAnswer> {
  const ready = await prepare(deps, wanted);
  const result = await send(deps, ready, wanted.signal);
  const own = wanted.data.filter((one) => one.source === "user").map((one) => one.text);
  const cleaned = cleanOutput(result.text, own.join("\n"));
  return {
    callId: ready.call.callId,
    ...cleaned,
    state: outputState(cleaned.text, result.finishReason, wanted.targets ?? []),
    finishReason: result.finishReason,
    usage: result.usage,
    model: ready.model,
    providerResponseId: result.providerResponseId,
    keySource: ready.keySource,
  };
}
