import { egressFetch } from "@shoutory/provider-sdk/egress";
import { fetchOf } from "@shoutory/provider-sdk/egress/fetch-adapter";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { describe, expect, it } from "vitest";
import { createDiscoveryCache, type Discovery, discover } from "./discovery.js";
import { type SsoReason, SsoRefusal } from "./refusal.js";

const ISSUER = "https://idp.fixture.example";
const operator = createOperatorPolicy({ allowCidrs: [] });

const document = (over: Record<string, unknown> = {}) => ({
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/keys`,
  userinfo_endpoint: `${ISSUER}/userinfo`,
  authorization_response_iss_parameter_supported: true,
  ...over,
});

const answering =
  (reply: () => Response): typeof fetch =>
  async () =>
    reply();
const json = (body: unknown) => () =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

async function reasonOf(input: Parameters<typeof discover>[0]): Promise<SsoReason | undefined> {
  try {
    await discover(input);
  } catch (error) {
    return error instanceof SsoRefusal ? error.reason : undefined;
  }
  return undefined;
}

describe("discovery of a provider", () => {
  it("reads the endpoints and whether the provider puts the issuer on its answers", async () => {
    const found = await discover({ issuer: ISSUER, fetch: answering(json(document())), operator });
    expect(found).toMatchObject({
      issuer: ISSUER,
      authorizationEndpoint: `${ISSUER}/authorize`,
      tokenEndpoint: `${ISSUER}/token`,
      jwksUri: `${ISSUER}/keys`,
      responseIssuerAdvertised: true,
    });
  });

  const REFUSED: [string, Record<string, unknown>, SsoReason][] = [
    [
      "an issuer that differs from the one asked",
      { issuer: "https://other.fixture.example" },
      "issuer_mismatch",
    ],
    [
      "an authorization endpoint that is not https",
      { authorization_endpoint: "http://idp.fixture.example/authorize" },
      "endpoint_not_https",
    ],
    [
      "a token endpoint on plain http",
      { token_endpoint: "http://idp.fixture.example/token" },
      "endpoint_not_https",
    ],
    ["a key set on plain http", { jwks_uri: "http://idp.fixture.example/keys" }, "endpoint_not_https"],
    [
      "a user-info endpoint on plain http",
      { userinfo_endpoint: "http://idp.fixture.example/userinfo" },
      "endpoint_not_https",
    ],
    [
      "a token endpoint on a private address",
      { token_endpoint: "https://10.0.0.5/token" },
      "endpoint_refused",
    ],
    ["a key set on a private address", { jwks_uri: "https://192.168.1.9/keys" }, "endpoint_refused"],
    ["a key set on the metadata address", { jwks_uri: "https://169.254.169.254/keys" }, "endpoint_refused"],
    [
      "a user-info endpoint on loopback",
      { userinfo_endpoint: "https://127.0.0.1/userinfo" },
      "endpoint_refused",
    ],
    ["a token endpoint on another port", { token_endpoint: `${ISSUER}:8443/token` }, "endpoint_refused"],
  ];

  it.each(REFUSED)("is refused with %s", async (_title, over, reason) => {
    const reply = answering(json(document(over)));
    expect(await reasonOf({ issuer: ISSUER, fetch: reply, operator })).toBe(reason);
  });
});

describe("discovery of a provider: what is refused in the answer", () => {
  it("is refused when the document is a redirect", async () => {
    const redirect = answering(
      () => new Response(null, { status: 302, headers: { location: "https://elsewhere.fixture.example/" } }),
    );
    expect(await reasonOf({ issuer: ISSUER, fetch: redirect, operator })).toBe("redirect_refused");
  });

  it("is refused when the answer is larger than the bound", async () => {
    const big = answering(
      () => new Response(JSON.stringify(document({ padding: "x".repeat(200_000) })), { status: 200 }),
    );
    expect(await reasonOf({ issuer: ISSUER, fetch: big, operator })).toBe("too_large");
  });

  it.each([
    ["a private address", "https://10.0.0.5"],
    ["plain http", "http://idp.fixture.example"],
    ["another port", "https://idp.fixture.example:8443"],
  ])(
    "is refused by the egress guard for an issuer on %s, before anything is sent",
    async (_title, issuer) => {
      const guarded = fetchOf(
        (request) => egressFetch(request, { request: { kind: "user_url" }, operator }),
        {
          followRedirects: false,
          maxBytes: 65_536,
        },
      );
      expect(await reasonOf({ issuer, fetch: guarded, operator })).toBe("endpoint_refused");
    },
  );
});

describe("the discovery cache", () => {
  const found = (issuer: string): Discovery => ({
    issuer,
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint: `${issuer}/token`,
    jwksUri: `${issuer}/keys`,
    responseIssuerAdvertised: false,
  });

  it("serves a document until it is old, then loads it again", async () => {
    let clock = 0;
    const cache = createDiscoveryCache({ maxEntries: 4, ttlMs: 1000, now: () => clock });
    let loads = 0;
    const load = async () => {
      loads += 1;
      return found(ISSUER);
    };
    await cache.resolve("org-1", ISSUER, load);
    await cache.resolve("org-1", ISSUER, load);
    clock = 1001;
    await cache.resolve("org-1", ISSUER, load);
    expect(loads).toBe(2);
  });

  it("never serves the document of the old issuer after the issuer of a configuration changes", async () => {
    const cache = createDiscoveryCache({ maxEntries: 4, ttlMs: 60_000, now: () => 0 });
    await cache.resolve("org-1", "https://old.fixture.example", async () =>
      found("https://old.fixture.example"),
    );
    const next = await cache.resolve("org-1", "https://new.fixture.example", async () =>
      found("https://new.fixture.example"),
    );
    expect(next.issuer).toBe("https://new.fixture.example");
    expect(cache.size).toBe(1);
  });

  it("holds at most the bound", async () => {
    const cache = createDiscoveryCache({ maxEntries: 2, ttlMs: 60_000, now: () => 0 });
    for (const key of ["a", "b", "c", "d"]) await cache.resolve(key, ISSUER, async () => found(ISSUER));
    expect(cache.size).toBe(2);
  });
});
