import { z } from "zod";
import { CliError, EXIT } from "../errors.js";
import { type Api, answerOf, failureOf, jsonOf, send } from "../http.js";

export const CLIENT_ID = "shoutory-cli";
const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

const metadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  revocation_endpoint: z.string(),
  device_authorization_endpoint: z.string(),
});

const deviceCode = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string(),
  expires_in: z.number().positive(),
  interval: z.number().positive().default(5),
});

type DeviceCode = z.infer<typeof deviceCode>;

export const tokenAnswer = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});

type Tokens = z.infer<typeof tokenAnswer>;

interface Clock {
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

const onOrigin = (api: Api, address: string): boolean => URL.parse(address)?.origin === api.server.origin;

/** The server's own description of its sign-in, which must name the server that was typed. */
export async function discover(api: Api): Promise<void> {
  const response = await send(api, {
    method: "GET",
    path: "/.well-known/oauth-authorization-server/api/auth",
  });
  const described = await answerOf(response, metadata);
  const { issuer, ...endpoints } = described;
  if (issuer !== `${api.server.origin}/api/auth`) {
    throw new CliError(EXIT.other, "the server names another issuer than the address typed");
  }
  if (!Object.values(endpoints).every((address) => onOrigin(api, address))) {
    throw new CliError(EXIT.other, "the server names a sign-in address on another origin");
  }
}

export const resourceOf = (server: URL): string => `${server.origin}/api/v1`;

export async function requestCode(api: Api, scopes: readonly string[]): Promise<DeviceCode> {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    scope: scopes.join(" "),
    resource: resourceOf(api.server),
  });
  const response = await send(api, { method: "POST", path: "/api/auth/device/code", body });
  const code = await answerOf(response, deviceCode);
  const page = URL.parse(code.verification_uri);
  if (!page || !onOrigin(api, code.verification_uri)) {
    throw new CliError(EXIT.other, "the server names an approval page on another origin");
  }
  // A link that carries the code would let someone send a person straight to an approval.
  if (page.href !== `${api.server.origin}/device`) {
    throw new CliError(EXIT.other, "the server's approval page is not a plain address");
  }
  return { ...code, verification_uri: page.href };
}

type Poll = { readonly tokens: Tokens } | { readonly slower: (wait: number) => number };

const same = (wait: number) => wait;
const doubled = (wait: number) => wait * 2;
const refusal = z.object({ error: z.string() });

const signInFailed = (message: string, details: readonly string[] = []) =>
  new CliError(EXIT.signedOut, message, details);

async function refused(response: Response, deviceCode: string): Promise<Poll> {
  const body = await jsonOf(response);
  const told = refusal.safeParse(body);
  const error = told.success ? told.data.error : "";
  if (error === "authorization_pending" || response.status === 429) return { slower: same };
  if (error === "slow_down") return { slower: (wait) => wait + 5000 };
  if (error === "access_denied") throw signInFailed("the sign-in was refused");
  if (error === "expired_token") throw signInFailed("the code expired; run login again");
  const { details } = failureOf(response.status, body, [deviceCode]);
  throw signInFailed(`the server did not grant the sign-in (status ${response.status})`, details);
}

async function poll(api: Api, code: DeviceCode): Promise<Poll> {
  const body = new URLSearchParams({
    grant_type: GRANT_TYPE,
    device_code: code.device_code,
    client_id: CLIENT_ID,
    resource: resourceOf(api.server),
  });
  let response: Response;
  try {
    response = await send(api, { method: "POST", path: "/api/auth/oauth2/token", body });
  } catch (error) {
    const unanswered = error instanceof TypeError || (error as Error).name === "TimeoutError";
    if (!unanswered) throw error;
    return { slower: doubled };
  }
  // A server in trouble has not refused the person; the code may still be good a little later.
  if (response.status >= 500) return { slower: doubled };
  return response.ok
    ? { tokens: await answerOf(response, tokenAnswer) }
    : refused(response, code.device_code);
}

/** Asks for the tokens until the person has decided, at the pace the server sets. */
export async function pollToken(api: Api, code: DeviceCode, clock: Clock): Promise<Tokens> {
  const deadline = clock.now() + code.expires_in * 1000;
  let wait = code.interval * 1000;
  for (;;) {
    await clock.sleep(wait);
    if (clock.now() >= deadline) throw signInFailed("the code expired; run login again");
    const outcome = await poll(api, code);
    if ("tokens" in outcome) return outcome.tokens;
    wait = outcome.slower(wait);
  }
}

/**
 * Ends this refresh token on the server, once: sending a revoked one again ends every CLI sign-in. Answers nothing when
 * it is ended, else what the server said about why not.
 */
export async function revoke(api: Api, refreshToken: string): Promise<readonly string[] | undefined> {
  const body = new URLSearchParams({
    token: refreshToken,
    token_type_hint: "refresh_token",
    client_id: CLIENT_ID,
  });
  try {
    const response = await send(api, { method: "POST", path: "/api/auth/oauth2/revoke", body });
    if (response.ok) return undefined;
    return failureOf(response.status, await jsonOf(response), [refreshToken]).details;
  } catch (error) {
    if (error instanceof CliError || error instanceof TypeError) return [];
    if (error instanceof Error && error.name === "TimeoutError") return [];
    throw error;
  }
}
