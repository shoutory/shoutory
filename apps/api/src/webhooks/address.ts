import { isIP } from "node:net";
import { isBlockedAddress } from "@shoutory/core/net";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";

export interface WebhookEgress {
  /** The one client every webhook request goes through, held to the operator's egress policy. */
  readonly fetch: (request: EgressRequest) => Promise<EgressResponse>;
  readonly lookup: (host: string) => Promise<readonly { address: string; family: 4 | 6 }[]>;
  /** The operator's allowlist on top of the built-in blocked ranges; absent, only the built-in ranges refuse. */
  readonly allows?: (address: string) => boolean;
}

export type CheckedAddress =
  | { readonly ok: true; readonly url: string; readonly resolved: boolean }
  | { readonly ok: false };

const MAX_LENGTH = 2048;
// A name that does not exist and a resolver that cannot answer now both leave the address unresolved.
const UNRESOLVED = new Set(["ENOTFOUND", "ENODATA", "EAI_AGAIN"]);
const LOOKUP_TIMEOUT_MS = 3000;

// The answers for the host, or nothing when none came in time.
async function answersFor(lookup: WebhookEgress["lookup"], host: string) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<readonly []>((resolve) => {
    timer = setTimeout(() => resolve([]), LOOKUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([lookup(host), late]);
  } finally {
    clearTimeout(timer);
  }
}

function parsed(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    // The stored form is what the limit bounds: it can be longer than what was typed.
    if (url.href.length > MAX_LENGTH) return undefined;
    const plain = url.protocol === "https:" && url.username === "" && url.password === "" && url.port === "";
    const named = url.hostname !== "localhost" && !url.hostname.endsWith(".localhost");
    return plain && named ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The save-time check of an endpoint address: https on port 443 with no userinfo, and a host whose every answer is a
 * public address. A host that does not exist yet is accepted and marked unresolved; sending checks it again.
 */
export async function checkWebhookAddress(raw: string, egress: WebhookEgress): Promise<CheckedAddress> {
  const url = parsed(raw);
  if (url === undefined) return { ok: false };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const allows = egress.allows ?? ((address: string) => !isBlockedAddress(address));
  if (isIP(host) !== 0) return allows(host) ? { ok: true, url: url.href, resolved: true } : { ok: false };
  let answers: readonly { address: string }[];
  try {
    answers = await answersFor(egress.lookup, host);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && UNRESOLVED.has(code)) return { ok: true, url: url.href, resolved: false };
    return { ok: false };
  }
  if (answers.length === 0) return { ok: true, url: url.href, resolved: false };
  return answers.every((answer) => allows(answer.address))
    ? { ok: true, url: url.href, resolved: true }
    : { ok: false };
}
