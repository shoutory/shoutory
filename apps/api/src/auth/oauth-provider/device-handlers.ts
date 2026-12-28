import { z } from "zod";
import { CLIENT_IP_HEADER } from "../auth.js";
import type { Ctx, Handler } from "../forward.js";
import { AUTH_BASE } from "../paths.js";
import { CLI_CLIENT_ID } from "./cli-client.js";
import { carriesForbidden } from "./client-metadata.js";
import { fromRequester } from "./device-code-store.js";
import { deviceApi } from "./device-plugin.js";
import { audiencesOf } from "./provider.js";
import { REFRESH_PREFIX, storedHashOf } from "./tokens.js";

// A parameter we do not know is dropped (RFC 8628 section 3.1). `user_id` is one of them: the library would bind the
// code to that person before anyone had seen it.
const codeRequest = z.object({
  client_id: z.string().max(128),
  scope: z.string().max(1024).optional(),
  resource: z.string().max(2048).optional(),
});

const codeAnswer = z.object({
  device_code: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  expires_in: z.number(),
  interval: z.number(),
});
const errorAnswer = z.object({ error: z.string(), error_description: z.string().optional() });

const HEADERS = { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" };
const answerOf = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: HEADERS });
const refused = (error: string, description: string) =>
  answerOf(400, { error, error_description: description });

const BAD_FIELDS = "the request has a wrong, forbidden or repeated field";

// RFC 6749 3.2: no parameter may be sent twice. These two clients are public, so a secret is refused, not ignored.
function formOf(text: string): Record<string, string> | undefined {
  const params = new URLSearchParams(text);
  const names = [...params.keys()];
  if (new Set(names).size !== names.length) return undefined;
  const form = Object.fromEntries(params);
  return carriesForbidden(form) ? undefined : form;
}

function checked(ctx: Ctx, text: string): { scope: string; resource: string } | Response {
  const parsed = codeRequest.safeParse(formOf(text));
  if (!parsed.success) return refused("invalid_request", BAD_FIELDS);
  const { client_id: clientId, scope, resource } = parsed.data;
  if (clientId !== CLI_CLIENT_ID)
    return refused("invalid_client", "this flow serves the command line client only");
  if (!scope?.trim()) return refused("invalid_scope", "name the scopes the program needs");
  if (resource !== audiencesOf(ctx.auth.publicOrigin).api) {
    return refused("invalid_target", "the resource is the API of this server");
  }
  return { scope, resource };
}

const code: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("device_code_ip", ctx.ip);
  const wanted = checked(ctx, await ctx.c.req.text());
  if (wanted instanceof Response) return wanted;
  const answer = await fromRequester(ctx.ip, () =>
    deviceApi(ctx.auth.library.api).deviceCode({
      body: { client_id: CLI_CLIENT_ID, ...wanted },
      headers: new Headers({ [CLIENT_IP_HEADER]: ctx.ip }),
      asResponse: true,
    }),
  );
  const body: unknown = await answer.json();
  return answer.ok
    ? answerOf(answer.status, codeAnswer.parse(body))
    : answerOf(answer.status, errorAnswer.parse(body));
};

const revocation = z.object({
  client_id: z.string().max(128),
  token: z.string().min(1).max(512),
  token_type_hint: z.string().max(32).optional(),
});

// The library's own revoke is not used: it reads a second revoke of one token, even one that arrives while the first
// runs, as a theft and ends every login of the person with this client. Here the one conditional update locks the row,
// so any other request matches nothing.
async function endRefreshToken(ctx: Ctx, token: string): Promise<void> {
  if (!token.startsWith(REFRESH_PREFIX)) return;
  const { adapter } = await ctx.auth.library.$context;
  await adapter.transaction(async (trx) => {
    const ended = await trx.incrementOne<{ id: string }>({
      model: "oauthRefreshToken",
      where: [
        { field: "token", value: storedHashOf(token.slice(REFRESH_PREFIX.length)) },
        { field: "clientId", value: CLI_CLIENT_ID },
        { field: "revoked", operator: "eq", value: null },
      ],
      increment: {},
      set: { revoked: new Date(ctx.auth.now()) },
    });
    if (ended) {
      await trx.deleteMany({ model: "oauthAccessToken", where: [{ field: "refreshId", value: ended.id }] });
    }
  });
}

// RFC 7009 for the command line's own refresh token. Any other token is answered alike and left as it is.
const revoke: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("oauth_revoke_ip", ctx.ip);
  const parsed = revocation.safeParse(formOf(await ctx.c.req.text()));
  if (!parsed.success) return refused("invalid_request", BAD_FIELDS);
  if (parsed.data.client_id !== CLI_CLIENT_ID)
    return refused("invalid_client", "this route serves the command line client only");
  await endRefreshToken(ctx, parsed.data.token);
  return new Response(null, { status: 200, headers: HEADERS });
};

export const DEVICE_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/device/code`]: code,
  [`POST ${AUTH_BASE}/oauth2/revoke`]: revoke,
};
