import type { AiProviderKind } from "@shoutory/core/ai";
import { z } from "zod";
import { replyError } from "./ai-error.js";

const MAX_PAGES = 10;
const modelPage = z.object({
  data: z.array(z.object({ id: z.string().max(200) })),
  has_more: z.boolean().optional(),
  last_id: z.string().nullish(),
});

interface ModelsCall {
  readonly kind: AiProviderKind;
  readonly baseURL: string;
  readonly key: string;
  readonly fetch: typeof fetch;
  readonly signal?: AbortSignal | undefined;
}

// https://platform.claude.com/docs/en/api/models/list (read 2026-12-30): its own key header, and pages.
function headersOf(call: ModelsCall): Record<string, string> {
  if (call.kind !== "anthropic") return { authorization: `Bearer ${call.key}` };
  return { "x-api-key": call.key, "anthropic-version": "2023-06-01" };
}

async function pageAt(call: ModelsCall, query: string) {
  const reply = await call.fetch(`${call.baseURL.replace(/\/+$/, "")}/models${query}`, {
    method: "GET",
    headers: headersOf(call),
    ...(call.signal ? { signal: call.signal } : {}),
  });
  if (!reply.ok) throw replyError(reply.status, await reply.text(), { key: call.key, content: [] });
  return modelPage.parse(await reply.json());
}

/** The ids of the models this key can use. No library call lists models, so this is our own request. */
export async function listModelIds(call: ModelsCall): Promise<readonly string[]> {
  const paged = call.kind === "anthropic";
  const ids: string[] = [];
  let query = paged ? "?limit=1000" : "";
  for (let asked = 0; asked < MAX_PAGES; asked += 1) {
    const page = await pageAt(call, query);
    ids.push(...page.data.map((model) => model.id));
    if (!paged || !page.has_more || !page.last_id) break;
    query = `?limit=1000&after_id=${encodeURIComponent(page.last_id)}`;
  }
  return ids;
}
