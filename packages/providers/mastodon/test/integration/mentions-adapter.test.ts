import { SealedSecret } from "@shoutory/core/crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMastodonAdapter } from "../../src/adapter.js";
import { type MastodonSimulator, startMastodonSimulator } from "../../src/simulator.js";
import { HOST, recorder } from "../support/instance.js";

// GET /api/v1/accounts/search (docs.joinmastodon.org/methods/accounts, read 2026-12-02): `q`, `limit` (default 40, at most
// 80) and `resolve`, with a user token; the answer is an array of accounts.
let sim: MastodonSimulator;
beforeAll(async () => {
  sim = await startMastodonSimulator({ now: () => new Date() });
});
afterAll(() => sim.close());

const adapter = createMastodonAdapter();
const SEARCH = "GET /api/v1/accounts/search";
const lookup = (token: string, query: string, limit = 10) => {
  if (!adapter.lookupMentions) throw new Error("the adapter has no mention lookup");
  const { context, seen } = recorder(sim);
  return {
    seen,
    done: adapter.lookupMentions(context, {
      accessToken: new SealedSecret(token),
      instanceHost: HOST,
      query,
      limit,
    }),
  };
};
const people = [
  { id: "1", username: "alice", acct: "alice", display_name: "Alice Doe" },
  { id: "2", username: "alicia", acct: "alicia@other.example", display_name: "Alicia" },
  { id: "3", username: "bob", acct: "bob", display_name: "Bob" },
];

describe("the lookup of accounts for a mention", () => {
  it("asks for the query, the limit and no web finger lookup, with the token, and answers each account", async () => {
    sim.reset();
    sim.seedDirectory(people);
    const call = lookup(sim.issueToken(), "ali", 5);
    const answer = await call.done;
    expect(answer).toMatchObject({ ok: true, effect: "none" });
    expect(answer.mentions).toEqual([
      { providerUserId: "1", handle: "alice", displayName: "Alice Doe" },
      { providerUserId: "2", handle: "alicia@other.example", displayName: "Alicia" },
    ]);
    expect(call.seen).toEqual([
      {
        host: HOST,
        method: "GET",
        path: "/api/v1/accounts/search",
        authorization: expect.stringMatching(/^Bearer token-/),
      },
    ]);
    expect(Object.fromEntries(sim.requests.at(-1)?.query ?? [])).toEqual({
      q: "ali",
      limit: "5",
      resolve: "false",
    });
  });

  it("url-encodes the query, so it cannot add a parameter", async () => {
    sim.reset();
    const token = sim.issueToken();
    await lookup(token, "a&resolve=true#x").done;
    const requests = sim.requests.filter((request) => request.path === "/api/v1/accounts/search");
    expect(requests.map((request) => Object.fromEntries(request.query))).toEqual([
      { q: "a&resolve=true#x", limit: "10", resolve: "false" },
    ]);
  });

  it("drops an account whose handle is not one a mention can carry", async () => {
    sim.reset();
    sim.seedDirectory([
      { id: "1", username: "ok", acct: "ok", display_name: "Fine" },
      { id: "2", username: "bad", acct: "x}} {{y", display_name: "Hostile" },
      { id: "3", username: "bad2", acct: "@everyone", display_name: "Hostile 2" },
    ]);
    expect((await lookup(sim.issueToken(), "ok").done).mentions?.map((one) => one.handle)).toEqual(["ok"]);
  });
});

describe("a lookup that fails", () => {
  const FAULTS: [string, object, object][] = [
    [
      "a 401",
      { kind: "respond", status: 401, body: { error: "The access token is invalid" } },
      { ok: false, errorClass: "auth_revoked" },
    ],
    [
      "a 429",
      { kind: "respond", status: 429, body: { error: "Too many requests" } },
      { errorClass: "rate_limited" },
    ],
    [
      "a 503",
      { kind: "respond", status: 503, body: { error: "unavailable" } },
      { errorClass: "retryable_before_send" },
    ],
    [
      "a body that is not a list",
      { kind: "respond", status: 200, body: { accounts: [] } },
      { errorClass: "unknown" },
    ],
  ];
  it.each(FAULTS)(
    "%s is a failed read with no effect, never an empty list",
    async (_name, fault, expected) => {
      sim.reset();
      sim.faults.failNext(SEARCH, fault as Parameters<typeof sim.faults.failNext>[1]);
      const answer = await lookup(sim.issueToken(), "ali").done;
      expect(answer).toMatchObject({ ok: false, effect: "none", ...expected });
      expect(answer.mentions).toBeUndefined();
    },
  );

  it("refuses an answer over the body bound as unusable", async () => {
    sim.reset();
    sim.faults.failNext(SEARCH, {
      kind: "respond",
      status: 200,
      body: [{ id: "1", username: "a", acct: "a", display_name: "x".repeat(300 * 1024) }],
    });
    expect(await lookup(sim.issueToken(), "ali").done).toMatchObject({ ok: false, errorClass: "unknown" });
  });
});
