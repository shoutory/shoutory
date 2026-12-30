import { AI_PROVIDER_KINDS, type AiProviderKind } from "@shoutory/core/ai";
import type { ModelProfile } from "@shoutory/core/ai/estimate";
import type { ErrorCode } from "@shoutory/core/errors";
import type { ReasonCode } from "@shoutory/core/reasons/catalog";
import { type TenantCtx, type TenantTx, withTenant } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { definerRefusal } from "../errors/definer-refusal.js";

/** A call refused before anything left: nothing is booked. */
export class AiCallRefused extends Error {
  constructor(
    readonly code: ReasonCode,
    /** The kind of answer a route gives for it. */
    readonly answer: ErrorCode = "conflict",
  ) {
    super(`ai call refused: ${code}`);
    this.name = "AiCallRefused";
  }
}

async function inTenant<T>(pool: AppPool, ctx: TenantCtx, run: (tx: TenantTx) => Promise<T>): Promise<T> {
  try {
    return await withTenant(pool, ctx, run);
  } catch (error) {
    const refusal = definerRefusal(error);
    const reason = refusal?.details?.reason;
    throw refusal && reason ? new AiCallRefused(reason as ReasonCode, refusal.code) : (refusal ?? error);
  }
}

const choiceRow = z.object({
  provider_kind: z.enum(AI_PROVIDER_KINDS),
  host_entry_id: z.uuid().nullable(),
  model: z.string(),
});

export interface AiChoice {
  readonly kind: AiProviderKind;
  readonly hostEntryId: string | null;
  readonly model: string;
}

/** The provider and model the workspace chose; nothing is chosen for it. */
export async function chosenModel(pool: AppPool, ctx: TenantCtx, workspaceId: string): Promise<AiChoice> {
  const found = await inTenant(pool, ctx, (tx) => tx.query("SELECT * FROM app.ai_choice($1)", [workspaceId]));
  const row = choiceRow.safeParse(found.rows[0]);
  if (!row.success) throw new AiCallRefused("ai_not_chosen");
  return { kind: row.data.provider_kind, hostEntryId: row.data.host_entry_id, model: row.data.model };
}

const profileRow = z.object({
  id: z.uuid(),
  model: z.string().nullable(),
  input_weight: z.coerce.number().int(),
  output_weight: z.coerce.number().int(),
  max_output_tokens: z.number().int(),
});

/** The model's own profile, else its kind's fallback. */
export async function profileOf(
  pool: AppPool,
  ctx: TenantCtx,
  choice: AiChoice,
): Promise<ModelProfile & { readonly id: string }> {
  const found = await inTenant(pool, ctx, (tx) =>
    tx.query(
      `SELECT id, model, input_weight, output_weight, max_output_tokens FROM app.ai_model_profiles
       WHERE provider_kind = $1 AND (model = $2 OR model IS NULL) ORDER BY model NULLS LAST LIMIT 1`,
      [choice.kind, choice.model],
    ),
  );
  const row = profileRow.parse(found.rows[0]);
  return {
    id: row.id,
    model: row.model,
    inputWeight: row.input_weight,
    outputWeight: row.output_weight,
    maxOutputTokens: row.max_output_tokens,
  };
}

export interface CallToStart {
  readonly callId: string;
  readonly workspaceId: string;
  readonly credentialId: string;
  readonly generation: number;
  readonly choice: AiChoice;
  readonly purpose: string;
  readonly profileId: string;
  readonly reserve: number;
  /** The writing request the call is for; the start is refused when another call holds it. */
  readonly requestId: string | null;
}

/** Counts the call and takes its reserve from the day's cap, or refuses it. */
export async function startCall(pool: AppPool, ctx: TenantCtx, call: CallToStart): Promise<void> {
  const { choice } = call;
  await inTenant(pool, ctx, (tx) =>
    tx.query("SELECT app.ai_call_start($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)", [
      call.callId,
      call.workspaceId,
      call.credentialId,
      call.generation,
      choice.kind,
      choice.hostEntryId,
      choice.model,
      call.purpose,
      call.profileId,
      call.reserve,
      call.requestId,
    ]),
  );
}
