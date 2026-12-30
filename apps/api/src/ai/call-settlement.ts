import { AiError, type AiErrorClass, type AiTextResult } from "@shoutory/core/ai";
import { type CallEstimate, creditsFor, type ModelProfile, reportedTokens } from "@shoutory/core/ai/estimate";
import { type TenantCtx, withTenant } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";

/** What a started call is settled with: the person who made it, and its id. */
export interface OpenCall {
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly principal: TenantCtx;
  readonly callId: string;
  /** The writing request whose answer is kept with the booking. */
  readonly claim?: { readonly workspaceId: string; readonly requestId: string } | undefined;
}

export interface KeptAnswer {
  readonly output: string;
  readonly finishReason: string;
}

export type Settlement =
  | { readonly release: AiErrorClass }
  | {
      readonly booked: number;
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly responseId: string | null;
    };

/** An answer: what it measured, and the call's own count for what the provider did not report. */
export function measured(profile: ModelProfile, estimate: CallEstimate, result: AiTextResult) {
  const inputTokens = reportedTokens(result.usage.inputTokens);
  const outputTokens = reportedTokens(result.usage.outputTokens);
  const booked = creditsFor(
    profile,
    inputTokens ?? estimate.inputTokens,
    outputTokens ?? new TextEncoder().encode(result.text).length,
  );
  return { booked, inputTokens, outputTokens, responseId: result.providerResponseId };
}

const refused = (status: number | undefined): boolean =>
  status !== undefined && status >= 400 && status < 500 && status !== 408;

/** A failure costs nothing only where it is known to: the request never left, or the provider refused it. */
export function failed(estimate: CallEstimate, error: unknown): Settlement {
  if (error instanceof AiError && (error.nothingSent || refused(error.status))) {
    return { release: error.errorClass };
  }
  return { booked: estimate.reserve, inputTokens: null, outputTokens: null, responseId: null };
}

const writeOf = (callId: string, settlement: Settlement): [string, unknown[]] =>
  "release" in settlement
    ? ["SELECT app.ai_call_release($1, $2)", [callId, settlement.release]]
    : [
        "SELECT app.ai_call_book($1, $2, $3, $4, $5)",
        [callId, settlement.booked, settlement.inputTokens, settlement.outputTokens, settlement.responseId],
      ];

const ATTEMPTS = 3;

/**
 * Settles the call, a few times over, and never fails: a call that stays open is booked by the sweeper. An answer to
 * keep is written in the booking's own transaction, so there is no booked call whose answer was dropped. False: that
 * answer was not kept, so it may not be handed out; its id would name nothing a post could be saved with.
 */
export async function settle(call: OpenCall, settlement: Settlement, kept?: KeptAnswer): Promise<boolean> {
  const [sql, params] = writeOf(call.callId, settlement);
  const { claim, callId } = call;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      return await withTenant(call.pool, call.principal, async (tx) => {
        let written = true;
        // The request's row before the call's, as the start takes them.
        if (claim && kept) {
          const found = await tx.query<{ written: boolean }>(
            "SELECT app.ai_generation_settle($1, $2, $3, $4, $5) AS written",
            [claim.workspaceId, claim.requestId, callId, kept.output, kept.finishReason],
          );
          written = found.rows[0]?.written === true;
        }
        await tx.query(sql, params);
        return written;
      });
    } catch {
      if (attempt === ATTEMPTS) call.logger.error({ callId: call.callId }, "ai_call_not_settled");
    }
  }
  return !(claim && kept);
}
