import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clientRows, type Peer, peerOf } from "../../support/cimd-world.js";
import { type OAuthWorld, startOAuthWorld } from "../../support/oauth-world.js";

const BODY = {
  client_name: "Fixture DCR app",
  redirect_uris: ["http://127.0.0.1:33418/callback"],
  application_type: "native",
  token_endpoint_auth_method: "none",
};

function limitsWorld() {
  const state: { w?: OAuthWorld } = {};
  beforeAll(async () => {
    state.w = await startOAuthWorld();
  }, 90_000);
  afterAll(() => state.w?.fx.close());
  const register = (peer: Peer) =>
    (state.w as OAuthWorld).fx.app.request(
      "/api/auth/oauth2/register",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(BODY) },
      peer,
    );
  const count = () => clientRows(state.w as OAuthWorld);
  // The first real registration makes the bucket; this then leaves it with one token, in one statement.
  const oneTokenLeft = (scope: string) =>
    (state.w as OAuthWorld).fx.admin((a) =>
      a.query("UPDATE app.rate_buckets SET tokens = 1 WHERE scope = $1", [scope]),
    );
  return { register, count, oneTokenLeft };
}

const refusedWithWait = async (answer: Response) => {
  expect(answer.status).toBe(429);
  expect(Number(answer.headers.get("retry-after"))).toBeGreaterThan(0);
};

describe("registrations from one address", () => {
  const { register, count, oneTokenLeft } = limitsWorld();

  it("stop at the end of the bucket with Retry-After and no client written", async () => {
    const mine = peerOf(30);
    expect((await register(mine)).status).toBe(201);
    await oneTokenLeft("oauth_register_ip");
    expect((await register(mine)).status).toBe(201);
    const before = await count();
    await refusedWithWait(await register(mine));
    expect(await count()).toBe(before);
    expect((await register(peerOf(31))).status).toBe(201);
  });
});

describe("registrations from everywhere", () => {
  const { register, count, oneTokenLeft } = limitsWorld();

  it("stop at the end of the bucket with Retry-After and no client written", async () => {
    expect((await register(peerOf(60))).status).toBe(201);
    await oneTokenLeft("oauth_register_global");
    expect((await register(peerOf(61))).status).toBe(201);
    const before = await count();
    await refusedWithWait(await register(peerOf(62)));
    expect(await count()).toBe(before);
  });
});
