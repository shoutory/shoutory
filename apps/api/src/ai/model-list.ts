import { openKeyClient } from "@shoutory/ai/key-use";
import type { AiProvider, AiProviderKind } from "@shoutory/core/ai";
import type { TenantTx } from "@shoutory/db/context";
import { callDefinerRows } from "../errors/definer-refusal.js";
import { Refusal } from "../errors/refusal.js";
import { nameOf } from "../names.js";
import { type AiCallLimits, aiFetchFor } from "./egress.js";
import { spendAiToken, type TestDeps } from "./keys.js";
import { keyRow, storedKeyOf } from "./stored-key.js";
import { type KeyVerdict, verdictOf } from "./verdict.js";

// The models a workspace may choose from, as its provider names them: bounded in time, size and number, and none of
// the provider's other words.

const LIMITS: AiCallLimits = { timeoutMs: 10_000, maxBytes: 1024 * 1024 };
/** The whole list, however many pages it takes. */
const WHOLE_MS = 15_000;
const MAX_MODELS = 500;
/** A model id as a workspace's settings hold it. */
export const modelId = nameOf(200);

export interface ModelListWanted {
  readonly workspaceId: string;
  readonly kind: AiProviderKind;
  readonly hostEntryId: string | null;
}

/** The client of the key that serves the provider here, with a token taken; the list itself is asked after `tx`. */
export async function modelListClient(
  tx: TenantTx,
  deps: TestDeps,
  wanted: ModelListWanted,
): Promise<AiProvider> {
  const [row] = await callDefinerRows(tx, "SELECT * FROM app.ai_key_for_models($1, $2, $3)", [
    wanted.workspaceId,
    wanted.kind,
    wanted.hostEntryId,
  ]);
  if (!row) throw new Refusal("not_found", "no key serves", { details: { reason: "ai_no_key" } });
  const client = openKeyClient(storedKeyOf(keyRow.parse(row)), deps.keys, aiFetchFor(deps.ai, LIMITS));
  await spendAiToken(tx, "ai_model_list", wanted.workspaceId);
  return client;
}

export interface ModelList {
  readonly verdict: KeyVerdict;
  readonly models: readonly string[];
}

export async function modelList(client: AiProvider): Promise<ModelList> {
  try {
    const listed = await client.listModels({ signal: AbortSignal.timeout(WHOLE_MS) });
    const names = new Set(listed.filter((id) => modelId.safeParse(id).data === id));
    return { verdict: "ok", models: [...names].sort().slice(0, MAX_MODELS) };
  } catch (error) {
    return { verdict: verdictOf(error), models: [] };
  }
}
