import type { Deps } from "../../src/cli.js";
import { fakeSession, fakeTransport, json, type Sent } from "./fakes.js";

export const server = "https://example.test";
export const workspace = "01980000-0000-7000-8000-000000000001";
const auth = `${server}/api/auth`;

export const me = {
  data: {
    principal: { kind: "oauth_grant", name: "Mona" },
    workspaces: [{ id: workspace, name: "Canary", scopes: ["channels:read"] }],
  },
};

/** The command line's surroundings, keeping what it wrote. */
export function terminal(home: string, overrides: Partial<Deps> = {}) {
  const written = { stdout: "", stderr: "", both: "" };
  const to = (stream: "stdout" | "stderr") => (chunk: string) => {
    written[stream] += chunk;
    written.both += chunk;
  };
  const deps: Deps = {
    ...fakeSession(home),
    stdin: () => Promise.resolve(""),
    stdout: to("stdout"),
    stderr: to("stderr"),
    ...overrides,
  };
  return { deps, written };
}

const metadata = {
  issuer: auth,
  authorization_endpoint: `${auth}/oauth2/authorize`,
  token_endpoint: `${auth}/oauth2/token`,
  revocation_endpoint: `${auth}/oauth2/revoke`,
  device_authorization_endpoint: `${auth}/device/code`,
};
const code = {
  device_code: "devcode-1",
  user_code: "BCDFGHJK",
  verification_uri: `${server}/device`,
  expires_in: 600,
  interval: 5,
};
const tokens = { access_token: "tok-canary1", refresh_token: "ref-canary1", expires_in: 900 };

/** A server that grants a sign-in once the token answers given to it are used up. */
export function signInServer(tokenAnswers: (() => Response)[] = [], userCode = code.user_code) {
  return fakeTransport(({ url }: Sent) => {
    const { pathname } = new URL(url);
    if (pathname.startsWith("/.well-known/")) return json(metadata);
    if (pathname === "/api/auth/device/code") return json({ ...code, user_code: userCode });
    if (pathname === "/api/auth/oauth2/token") return tokenAnswers.shift()?.() ?? json(tokens);
    if (pathname === "/api/v1/me") return json(me);
    return json({});
  });
}
