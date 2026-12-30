import { randomUUID } from "node:crypto";
import { cleanOutput, outputState } from "@shoutory/ai/output";
import { AiError } from "@shoutory/core/ai";
import { z } from "zod";
import { type AiCallDeps, callModel, estimateModelCalls } from "../../ai/call.js";
import { AiCallRefused } from "../../ai/call-start.js";
import { spendAiToken } from "../../ai/keys.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT, type Scoped } from "../../http/define-route.js";
import {
  assertAiOn,
  assertFits,
  assertWritingOn,
  estimateBody,
  type Networks,
  possibleCalls,
  promptHash,
  runBody,
  type WritingCall,
  writingCall,
} from "./writing-request.js";

// The writing assistant, for a signed-in person who may edit posts. Nothing here touches a post: an answer is a
// suggestion. One request id is one paid call, however often it is sent.

export interface AiWritingDeps {
  readonly call: AiCallDeps;
  readonly networks: Networks;
}

const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid });
const acceptParams = z.strictObject({ workspace_id: uuid, generation_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/ai/writing";
const SPLIT = { ...EDIT, split: true } as const;

// A call's failure as the answer of the request. A provider's own words never leave the call.
function refusalOf(error: unknown): unknown {
  if (error instanceof AiCallRefused) {
    return new Refusal(error.answer, "ai call refused", { details: { reason: error.code } });
  }
  if (!(error instanceof AiError)) return error;
  const refuse = (
    ...[code, reason]: ["unprocessable_content" | "conflict" | "service_unavailable", Reason]
  ) => new Refusal(code, "ai call failed", { details: { reason } });
  if (error.errorClass === "refused_input") return refuse("unprocessable_content", "ai_text_too_long");
  if (error.errorClass === "rejected_key") return refuse("conflict", "ai_key_refused");
  return refuse("service_unavailable", "ai_no_answer");
}
type Reason = "ai_text_too_long" | "ai_key_refused" | "ai_no_answer";

async function answered<T>(made: Promise<T>): Promise<T> {
  try {
    return await made;
  } catch (error) {
    throw refusalOf(error);
  }
}

interface Claim extends Record<string, unknown> {
  readonly outcome: "claimed" | "answered" | "running" | "lost" | "reused";
  readonly id: string;
  readonly output: string;
  readonly finish_reason: string;
}

const UNCLAIMED = {
  running: "ai_still_running",
  lost: "ai_answer_lost",
  reused: "ai_request_reused",
} as const;

// The kept answer, shown as the first time: what it is measured against may have changed, the text has not.
function kept(claim: Claim, call: WritingCall, text: string) {
  const shown = cleanOutput(claim.output, text, call.bannedWords);
  return {
    id: claim.id,
    text: shown.text,
    state: outputState(shown.text, claim.finish_reason, call.targets ?? []),
    new_links: shown.newLinks,
    banned_words: shown.bannedWords,
  };
}

// The token is taken and committed before anything is read or composed, so a request that is then refused or fails
// has cost it too.
async function charge(scoped: Scoped, rate: "ai_writing_estimate" | "ai_writing_run", userId: string) {
  await scoped(true, (tx, scope) => spendAiToken(tx, rate, `${scope.workspaceId}\0${userId}`, rate));
}

function registerEstimate(app: App, deps: AiWritingDeps): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/estimate`,
    policy: "session",
    access: SPLIT,
    params,
    body: estimateBody,
    handler: async ({ c, scoped, body }) => {
      const userId = c.get("session").userId;
      await charge(scoped, "ai_writing_estimate", userId);
      assertFits(body.text);
      const { each, fitted } = await scoped(true, async (tx, scope) => {
        await assertWritingOn(tx, scope);
        await assertAiOn(tx, scope.workspaceId);
        return possibleCalls(tx, scope, deps.networks, body);
      });
      const principal = { principalKind: "user", principalId: userId } as const;
      const wanted = [...each, ...fitted].map((call) => ({ ...call, principal }));
      // A rewrite is always possible, so there is a first one.
      const [first, ...rest] = wanted as [(typeof wanted)[number], ...typeof wanted];
      const figure = await answered(estimateModelCalls(deps.call, [first, ...rest]));
      const { reserves, provider, model, keySource } = figure;
      const fits = reserves.slice(each.length);
      return {
        each: Math.max(...reserves.slice(0, each.length)),
        fitted: fits.length > 0 ? Math.max(...fits) : null,
        provider,
        model,
        key_source: keySource,
      };
    },
  });
}

function registerRun(app: App, deps: AiWritingDeps): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/run`,
    policy: "session",
    access: SPLIT,
    params,
    body: runBody,
    handler: async ({ c, scoped, body }) => {
      const callId = randomUUID();
      const { request_id: requestId, max_cost: maxReserve, ...asked } = body;
      await charge(scoped, "ai_writing_run", c.get("session").userId);
      assertFits(asked.text);
      const { call, claim } = await scoped(true, async (tx, scope) => {
        await assertWritingOn(tx, scope);
        const call = await writingCall(tx, scope, deps.networks, asked);
        const claim = await callDefiner<Claim>(
          tx,
          "SELECT * FROM app.ai_generation_claim($1, $2, $3, $4, $5)",
          [scope.workspaceId, requestId, callId, asked.action, promptHash(asked)],
        );
        return { call, claim };
      });
      if (claim.outcome === "answered") return kept(claim, call, asked.text);
      if (claim.outcome !== "claimed") {
        const details = { reason: UNCLAIMED[claim.outcome] };
        throw new Refusal("conflict", "the request is not to be run", { details });
      }
      // No signal of the request: a call that left is paid for, and its answer is kept for the repeat.
      const principal = { principalKind: "user", principalId: c.get("session").userId } as const;
      const wanted = { ...call, principal, callId, claim: { requestId }, maxReserve };
      const made = await answered(callModel(deps.call, wanted));
      return {
        id: claim.id,
        text: made.text,
        state: made.state,
        new_links: made.newLinks,
        banned_words: made.bannedWords,
      };
    },
  });
}

function registerAccept(app: App): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{generation_id}/accept`,
    policy: "session",
    access: EDIT,
    params: acceptParams,
    handler: async ({ tx, scope, params: named }) => {
      await assertWritingOn(tx, scope);
      const { marked } = await callDefiner<{ marked: boolean }>(
        tx,
        "SELECT app.ai_generation_accept($1, $2) AS marked",
        [scope.workspaceId, named.generation_id],
      );
      if (!marked) throw new Refusal("not_found", "no answer of this person");
      return new Response(null, { status: 204 });
    },
  });
}

export function registerAiWriting(app: App, deps: AiWritingDeps): void {
  registerEstimate(app, deps);
  registerRun(app, deps);
  registerAccept(app);
}
