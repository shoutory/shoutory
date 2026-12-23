import { isAPIError } from "better-auth/api";
import type { Context } from "hono";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import type { AppEnv } from "../../routes/define-route.js";
import type { AuthService } from "../auth.js";
import type { Ctx, Handler } from "../forward.js";
import { type ClientMetadata, vetDcrBody } from "./client-metadata.js";
import { withCaller } from "./registration-audit.js";

/** A registration is a few small fields; anything larger is not one, and is recorded as such. */
export const registrationBody = (auth: AuthService) => ({
  maxBytes: 8 * 1024,
  onOversize: (c: Context<AppEnv>) =>
    withCaller({ address: c.get("clientAddress"), requestId: c.get("requestId") }, () =>
      auth.registrationAudit.paced("dcr", "too_large"),
    ),
});

const ANSWER = z.object({
  client_id: z.string(),
  client_id_issued_at: z.number().optional(),
  client_name: z.string().optional(),
  redirect_uris: z.array(z.string()),
  grant_types: z.array(z.string()),
  response_types: z.array(z.string()),
  token_endpoint_auth_method: z.string(),
  application_type: z.string().optional(),
  scope: z.string().optional(),
});

const NO_STORE = { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" };

// The error names are RFC 7591's; the description never carries a word of the request.
const refusal = (error: string, description: string): Response =>
  new Response(JSON.stringify({ error, error_description: description }), { status: 400, headers: NO_STORE });

async function bodyOf(request: Request): Promise<unknown> {
  try {
    return JSON.parse(await request.text());
  } catch {
    return undefined;
  }
}

// The library is called in process and never over HTTP: its own route stays disabled, so the checks above it cannot
// be skipped. The metadata is already vetted, so the library gets a public client with no secret and no key.
async function registerWith(ctx: Ctx, metadata: ClientMetadata): Promise<Response> {
  try {
    const made = ANSWER.parse(await ctx.auth.library.api.registerOAuthClient({ body: metadata }));
    await ctx.auth.registrationAudit.registered(made.client_id, "dcr");
    return new Response(JSON.stringify(made), { status: 201, headers: NO_STORE });
  } catch (error) {
    if (isAPIError(error)) return refused(ctx, "invalid_client_metadata");
    throw error;
  }
}

// What an auditor needs of a refusal is the kind and the error name, never a word of the request.
async function refused(
  ctx: Ctx,
  error: "invalid_client_metadata" | "invalid_redirect_uri",
): Promise<Response> {
  await ctx.auth.registrationAudit.refused("dcr", error);
  return refusal(error, "the registration is refused");
}

async function spendBuckets(ctx: Ctx): Promise<void> {
  try {
    await ctx.auth.throttle.spendIp("oauth_register_ip", ctx.ip);
    await ctx.auth.throttle.spend("oauth_register_global", "all");
  } catch (error) {
    if (error instanceof Refusal && error.code === "too_many_requests")
      await ctx.auth.registrationAudit.paced("dcr", "throttled");
    throw error;
  }
}

// Both buckets are spent before the body is read, so a flood is refused without parsing it or writing a row each time.
export const register: Handler = async (ctx) =>
  withCaller({ address: ctx.ip, requestId: ctx.c.get("requestId") }, async () => {
    await spendBuckets(ctx);
    const body = await bodyOf(ctx.c.req.raw);
    const vetted = body === undefined ? undefined : vetDcrBody(body);
    if (vetted === undefined) return refused(ctx, "invalid_client_metadata");
    return vetted.ok ? registerWith(ctx, vetted.metadata) : refused(ctx, vetted.error);
  });
