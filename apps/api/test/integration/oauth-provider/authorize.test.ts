import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approve,
  authorize,
  CALLBACK,
  exchange,
  type OAuthWorld,
  pkce,
  seedClient,
  startOAuthWorld,
} from "../../support/oauth-world.js";

const BASE = "https://app.example.test";
let w: OAuthWorld;
let clientId: string;
beforeAll(async () => {
  w = await startOAuthWorld();
  clientId = await seedClient(w);
}, 90_000);
afterAll(() => w.fx.close());

describe("the authorization request", () => {
  it.each([
    ["an unregistered host", "https://evil.example.test/callback"],
    ["a different case", "https://client.example.test/Callback"],
    ["a different port", "https://client.example.test:8443/callback"],
    ["a different path", "https://client.example.test/callback/extra"],
    ["a prefix of the registered path", "https://client.example.test/call"],
    ["a fragment", `${CALLBACK}#frag`],
  ])(
    "an unregistered redirect_uri, or one differing by case, port (non-loopback), path or fragment, gets the error page and no redirect (%s)",
    async (_name, uri) => {
      const answer = await authorize(w, w.owner, { clientId, redirectUri: uri });
      const target = new URL(answer.headers.get("location") ?? "/", BASE);
      // Never sent back to the asker's address: the answer is an error page of this origin.
      expect(target.origin).toBe(BASE);
      expect(target.searchParams.get("code")).toBeNull();
      expect(target.pathname).not.toBe("/oauth/consent");
      expect(answer.status === 302 ? target.pathname : "/error").toMatch(/error/);
    },
  );

  it("the error page for an unregistered redirect does not echo the URI", async () => {
    const uri = "https://evil-echo-canary.example.test/callback?x=1&y=2";
    const answer = await authorize(w, w.owner, { clientId, redirectUri: uri });
    const text = `${await answer.clone().text()}\n${answer.headers.get("location") ?? ""}`;
    for (const form of [
      uri,
      encodeURIComponent(uri),
      uri.replaceAll("&", "&amp;"),
      "evil-echo-canary",
      Buffer.from(uri).toString("base64"),
    ]) {
      expect(text).not.toContain(form);
    }
  });
});

describe("an authorization request from a client that expired or never existed", () => {
  const gone = async () => {
    const id = await seedClient(w);
    await w.fx.admin((a) => a.query("DELETE FROM auth.oauth_client WHERE client_id = $1", [id]));
    return id;
  };

  it.each([
    ["a purged client_id", gone],
    ["a client_id that never existed", async () => "never-registered-client-canary-1"],
  ])(
    "lands on the expired-registration page of this origin for %s, with no redirect to the asker and nothing echoed",
    async (_name, make) => {
      const id = await make();
      const uri = "https://evil-echo-canary.example.test/callback";
      const answer = await authorize(w, w.owner, { clientId: id, redirectUri: uri });
      const target = new URL(answer.headers.get("location") ?? "/", BASE);
      const text = `${await answer.clone().text()}\n${answer.headers.get("location") ?? ""}`;
      expect([answer.status, target.origin, target.pathname, target.search]).toEqual([
        302,
        BASE,
        "/oauth/expired",
        "",
      ]);
      for (const secret of [id, "evil-echo-canary", encodeURIComponent(uri)])
        expect(text).not.toContain(secret);
    },
  );
});

describe("an authorization request from a client that is disabled", () => {
  it("gets the standard error, not the expired-registration page", async () => {
    const id = await seedClient(w);
    await w.fx.admin((a) =>
      a.query("UPDATE auth.oauth_client SET disabled = true WHERE client_id = $1", [id]),
    );
    const answer = await authorize(w, w.owner, { clientId: id });
    const target = new URL(answer.headers.get("location") ?? "/", BASE);
    expect([answer.status, target.pathname, target.searchParams.get("error")]).toEqual([
      302,
      "/api/auth/error",
      "client_disabled",
    ]);
  });
});

describe("sign-in and PKCE on the authorization request", () => {
  it("an unauthenticated authorize goes to sign-in, with no open redirect", async () => {
    const answer = await authorize(w, undefined, { clientId });
    expect(answer.status).toBe(302);
    const target = new URL(answer.headers.get("location") ?? "", BASE);
    expect(target.origin).toBe(BASE);
    expect(target.pathname).toBe("/sign-in");
    expect(target.toString()).not.toContain("evil");
  });

  it.each([
    ["no challenge", { challenge: null }],
    ["the plain method", { method: "plain" }],
  ])("an authorization request with %s is refused and issues no code", async (_name, over) => {
    const answer = await authorize(w, w.owner, { clientId, ...over });
    const target = new URL(answer.headers.get("location") ?? "/", BASE);
    expect(target.searchParams.get("code")).toBeNull();
    expect(target.pathname).not.toBe("/oauth/consent");
    expect(answer.status === 400 || target.searchParams.has("error") || /error/.test(target.pathname)).toBe(
      true,
    );
  });

  it("a token request with a wrong verifier is refused as an invalid grant, and so is one with no verifier", async () => {
    const wrongOne = await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
    const wrong = await exchange(w, { clientId, code: wrongOne.code, verifier: pkce().verifier });
    expect([wrong.status, wrong.body.error]).toEqual([400, "invalid_grant"]);
    const noneOne = await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
    expect((await exchange(w, { clientId, code: noneOne.code })).status).toBe(400);
  });

  it("a wrong try spends the code, so the right verifier no longer redeems it", async () => {
    const approved = await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
    expect(approved.code).not.toBe("");
    await exchange(w, { clientId, code: approved.code, verifier: pkce().verifier });
    const late = await exchange(w, { clientId, code: approved.code, verifier: approved.verifier });
    expect(late.status).toBe(400);
  });

  it("a second authorize for a client the user already approved shows the consent page again", async () => {
    await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
    const again = await authorize(w, w.owner, { clientId });
    const target = new URL(again.headers.get("location") ?? "/", BASE);
    expect([again.status, target.pathname]).toEqual([302, "/oauth/consent"]);
  });
});
