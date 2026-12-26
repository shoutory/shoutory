import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authorizeUrl,
  type Doc,
  documentOf,
  freshClientId,
  jsonAnswer,
  LOOPBACK,
  reachedConsent,
  Scripted,
  textOf,
} from "../../support/cimd-world.js";
import {
  approve,
  authorize,
  authorizeQuery,
  CALLBACK,
  exchange,
  type OAuthWorld,
  pkce,
  raw,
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

const ERROR_PAGE = [302, BASE, "/oauth/error", ""];
const landedOn = (answer: Response) => {
  const target = new URL(answer.headers.get("location") ?? "/", BASE);
  return [answer.status, target.origin, target.pathname, target.search];
};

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
      // Never sent back to the asker's address: the answer is the error page of this origin.
      expect(landedOn(answer)).toEqual(ERROR_PAGE);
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

describe("a request that no app can be sent back from", () => {
  const CANARY = "evil-9-canary";
  const disabled = async () => {
    const id = await seedClient(w);
    await w.fx.admin((a) =>
      a.query("UPDATE auth.oauth_client SET disabled = true WHERE client_id = $1", [id]),
    );
    return id;
  };
  const known = async () => clientId;
  const ask = async (client: () => Promise<string>, over: { resource?: string }, extra = "") => {
    const query = authorizeQuery({ clientId: await client(), ...over });
    return raw(w, `/api/auth/oauth2/authorize?${query}${extra}`, { headers: { cookie: w.owner.cookie } });
  };

  it.each<[string, () => Promise<Response>]>([
    ["the app is disabled", () => ask(disabled, {})],
    ["the resource is not ours", () => ask(known, { resource: `https://${CANARY}.example.test/api` })],
    ["there is a request object", () => ask(known, {}, `&request=${CANARY}`)],
    ["there is a request address", () => ask(known, {}, `&request_uri=https://${CANARY}.example.test/r`)],
  ])("lands on the error page with nothing echoed when %s", async (_name, run) => {
    const answer = await run();
    expect(landedOn(answer)).toEqual(ERROR_PAGE);
    expect(await textOf(answer)).not.toContain(CANARY);
  });
});

describe("an app whose client document cannot be used", () => {
  const scripted = new Scripted();
  let documents: OAuthWorld;
  beforeAll(async () => {
    documents = await startOAuthWorld(undefined, { clientMetadataFetch: scripted.fetch });
  }, 90_000);
  afterAll(() => documents.fx.close());

  const served = (over: Doc = {}) => {
    const id = freshClientId();
    scripted.put(id, jsonAnswer(documentOf(id, over)));
    return id;
  };
  const ask = (id: string, on?: ReturnType<OAuthWorld["fx"]["appOn"]>) =>
    on
      ? documents.fx.request(
          `/api/auth/oauth2/authorize?${authorizeQuery({ clientId: id, redirectUri: LOOPBACK })}`,
          { headers: { cookie: documents.owner.cookie } },
          on,
        )
      : authorizeUrl(documents, documents.owner.cookie, id);

  it("lands on the error page when the document is refused", async () => {
    const answer = await ask(served({ client_secret: "x" }));
    expect(landedOn(answer)).toEqual(ERROR_PAGE);
  });

  it("lands on the error page when the document cannot be reached", async () => {
    const answer = await ask(freshClientId());
    expect(landedOn(answer)).toEqual(ERROR_PAGE);
  });

  it("lands on the error page when the fetch is over its rate limit", async () => {
    expect(reachedConsent(await ask(served()))).toBe(true);
    await documents.fx.admin((a) =>
      a.query(
        "UPDATE app.rate_buckets SET tokens = 0, refilled_at = clock_timestamp() WHERE scope = 'cimd_fetch_global'",
      ),
    );
    expect(landedOn(await ask(served()))).toEqual(ERROR_PAGE);
  });

  it("answers 503, not the error page, when the database is down", async () => {
    const dead = new URL(documents.fx.db.url("auth"));
    dead.port = "1";
    const answer = await ask(served(), documents.fx.appOn(dead.toString()));
    expect(answer.status).toBe(503);
    expect(answer.headers.get("location")).toBeNull();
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
  ])("an authorization request with %s goes back to the app as invalid_request", async (_name, over) => {
    const answer = await authorize(w, w.owner, { clientId, ...over });
    const target = new URL(answer.headers.get("location") ?? "/", BASE);
    expect([answer.status, `${target.origin}${target.pathname}`]).toEqual([302, CALLBACK]);
    expect([target.searchParams.get("error"), target.searchParams.get("state")]).toEqual([
      "invalid_request",
      "state-oauth-test-1",
    ]);
    expect(target.searchParams.get("code")).toBeNull();
  });

  it("a token request with a wrong verifier is refused as an invalid grant, and so is one with no verifier", async () => {
    const wrongOne = await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
    const wrong = await exchange(w, { clientId, code: wrongOne.code, verifier: pkce().verifier });
    expect([wrong.status, wrong.body.error]).toEqual([400, "invalid_grant"]);
    const noneOne = await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
    expect((await exchange(w, { clientId, code: noneOne.code })).status).toBe(400);
  });

  it("a wrong verifier leaves the code for the right one, which redeems it once", async () => {
    const approved = await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
    const redeem = (verifier: string) => exchange(w, { clientId, code: approved.code, verifier });
    const wrong = await redeem(pkce().verifier);
    expect([wrong.status, wrong.body.error]).toEqual([400, "invalid_grant"]);
    expect((await redeem(approved.verifier)).status).toBe(200);
    expect((await redeem(approved.verifier)).status).toBe(400);
  });

  it("a second authorize for a client the user already approved shows the consent page again", async () => {
    await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
    const again = await authorize(w, w.owner, { clientId });
    const target = new URL(again.headers.get("location") ?? "/", BASE);
    expect([again.status, target.pathname]).toEqual([302, "/oauth/consent"]);
  });
});
