import { expect } from "vitest";
import { upsertCliClient } from "../../src/auth/oauth-provider/cli-client.js";
import { ORIGIN } from "../integration/auth/harness.js";
import {
  API,
  CALLBACK,
  form,
  type OAuthWorld,
  raw,
  SAME_ORIGIN,
  tokenCall,
  type User,
} from "./oauth-world.js";

export const CLI = "shoutory-cli";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const CLI_SCOPES = [
  "offline_access",
  "posts:read",
  "posts:create",
  "posts:schedule",
  "drafts:create",
  "channels:read",
  "media:read",
];

/**
 * The first-party client, written by the server's own start-up step. A test that drives the browser flow as this client
 * names the grant types to add, which also gives it the test callback.
 */
export async function seedCli(w: OAuthWorld, extraGrants: string[] = []): Promise<string> {
  await upsertCliClient(w.fx.db.pool("auth"), ORIGIN);
  if (extraGrants.length > 0) {
    await w.fx.admin((a) =>
      a.query(
        `UPDATE auth.oauth_client SET grant_types = grant_types || $2::text[], redirect_uris = ARRAY[$3],
           response_types = ARRAY['code'] WHERE client_id = $1`,
        [CLI, extraGrants, CALLBACK],
      ),
    );
  }
  return CLI;
}

export type Peer = { incoming: { socket: { remoteAddress: string } } };
export const fromAddress = (address: string): Peer => ({ incoming: { socket: { remoteAddress: address } } });

export interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly retryAfter: string | null;
}
const answerOf = async (response: Response): Promise<Answer> => {
  const text = await response.text();
  return {
    status: response.status,
    body: (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>,
    retryAfter: response.headers.get("retry-after"),
  };
};
export const errorOf = (answer: Answer) => answer.body.error as { code?: string; message?: string };

export async function requestCode(
  w: OAuthWorld,
  over: Record<string, string | undefined> = {},
  peer?: Peer,
): Promise<Answer> {
  const fields = { client_id: CLI, scope: CLI_SCOPES.join(" "), resource: API, ...over };
  const init = form(
    Object.fromEntries(
      Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
  );
  const path = "/api/auth/device/code";
  return answerOf(await (peer ? w.fx.app.request(path, init, peer) : raw(w, path, init)));
}

export interface Code {
  readonly deviceCode: string;
  readonly userCode: string;
}
export async function startCode(w: OAuthWorld, scope = CLI_SCOPES.join(" ")): Promise<Code> {
  const answer = await requestCode(w, { scope });
  expect(answer.status, "the code request").toBe(200);
  return { deviceCode: String(answer.body.device_code), userCode: String(answer.body.user_code) };
}

export interface ActOptions {
  /** Headers of a browser's own request that this one leaves out. */
  readonly without?: keyof typeof SAME_ORIGIN;
  readonly headers?: Record<string, string>;
  readonly peer?: Peer;
}
/** What the person's page sends: the signed-in session, the browser headers and the code in the body. */
export async function act(
  w: Pick<OAuthWorld, "fx">,
  action: "lookup" | "approve" | "deny",
  who: User | undefined,
  body: Record<string, unknown>,
  o: ActOptions = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    ...SAME_ORIGIN,
    ...(who ? { cookie: who.cookie } : {}),
    ...o.headers,
  };
  if (o.without) delete headers[o.without];
  const init = { method: "POST", headers, body: JSON.stringify(body) };
  const path = `/api/auth/device/${action}`;
  return answerOf(await (o.peer ? w.fx.app.request(path, init, o.peer) : raw(w, path, init)));
}

export const lookup = (w: OAuthWorld, who: User, userCode: string, o: ActOptions = {}) =>
  act(w, "lookup", who, { user_code: userCode }, o);
export const approveCode = (w: OAuthWorld, who: User, userCode: string, workspaces: string[]) =>
  act(w, "approve", who, { user_code: userCode, workspace_ids: workspaces });

export const poll = (w: OAuthWorld, deviceCode: string) =>
  tokenCall(w, { grant_type: DEVICE_GRANT, client_id: CLI, device_code: deviceCode, resource: API });

/** Lets the next poll come at once, as if the interval had passed. */
export const rewind = (w: OAuthWorld) =>
  w.fx.admin((a) => a.query("UPDATE auth.device_code SET last_polled_at = NULL"));

export interface Login extends Code {
  readonly access: string;
  readonly refresh: string;
}
/** The whole flow of one machine: a code, the person's approval, and the tokens of the next poll. */
export async function login(w: OAuthWorld, who: User, workspaces: string[], scope?: string): Promise<Login> {
  const code = await startCode(w, scope);
  expect((await lookup(w, who, code.userCode)).status, "the lookup").toBe(200);
  expect((await approveCode(w, who, code.userCode, workspaces)).status, "the approval").toBe(200);
  const issued = await poll(w, code.deviceCode);
  expect(issued.status, "the poll").toBe(200);
  return { ...code, access: String(issued.body.access_token), refresh: String(issued.body.refresh_token) };
}
