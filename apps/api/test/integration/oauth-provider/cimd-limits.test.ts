import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auditRows,
  authorizeUrl,
  documentOf,
  freshClientId,
  jsonAnswer,
  peerOf,
  reachedConsent,
  Scripted,
} from "../../support/cimd-world.js";
import { type OAuthWorld, startOAuthWorld } from "../../support/oauth-world.js";

// One world for each bucket, so the tokens one case spends never reach another.
function limitsWorld() {
  const scripted = new Scripted();
  const state: { w?: OAuthWorld } = {};
  beforeAll(async () => {
    state.w = await startOAuthWorld(undefined, { clientMetadataFetch: scripted.fetch });
  }, 90_000);
  afterAll(() => state.w?.fx.close());
  const consentFor = async (id: string, peer: ReturnType<typeof peerOf>) =>
    reachedConsent(
      await authorizeUrl(state.w as OAuthWorld, (state.w as OAuthWorld).owner.cookie, id, { peer }),
    );
  const valid = (id: string) => scripted.put(id, jsonAnswer(documentOf(id)));
  // The first real request makes the bucket; this then leaves it with one token, in one statement.
  const oneTokenLeft = (scope: string) =>
    (state.w as OAuthWorld).fx.admin((a) =>
      a.query("UPDATE app.rate_buckets SET tokens = 1 WHERE scope = $1", [scope]),
    );
  return { scripted, consentFor, valid, oneTokenLeft, world: () => state.w as OAuthWorld };
}

describe("the record of a fetch that is refused before it is made", () => {
  const { scripted, consentFor, valid, world } = limitsWorld();
  const refusals = () => auditRows(world(), "oauth.client_refused");
  const newClient = () => {
    const id = freshClientId();
    valid(id);
    return id;
  };

  it("is written once for an address, with its address, and stays under one cap for all addresses", async () => {
    expect(await consentFor(newClient(), peerOf(90))).toBe(true);
    await world().fx.admin((a) =>
      a.query(
        "UPDATE app.rate_buckets SET tokens = 0, refilled_at = clock_timestamp() WHERE scope = 'cimd_fetch_global'",
      ),
    );
    const [before, calls] = [(await refusals()).length, scripted.calls.length];
    expect(await consentFor(newClient(), peerOf(91))).toBe(false);
    expect(await consentFor(newClient(), peerOf(91))).toBe(false);
    const after = await refusals();
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toMatchObject({ metadata: { kind: "cimd" }, has_ip: true });
    const tooLong = freshClientId(`/oauth/${"x".repeat(130)}.json`);
    expect(await consentFor(tooLong, peerOf(92))).toBe(false);
    expect(await refusals()).toHaveLength(before + 2);
    await world().fx.admin((a) =>
      a.query("UPDATE app.rate_buckets SET tokens = 1 WHERE scope = 'oauth_refused_global'"),
    );
    for (const address of [93, 94, 95]) expect(await consentFor(newClient(), peerOf(address))).toBe(false);
    expect(await refusals()).toHaveLength(before + 3);
    expect(scripted.calls).toHaveLength(calls);
  });
});

describe("fetches from one address", () => {
  const { scripted, consentFor, valid, oneTokenLeft } = limitsWorld();

  it("stop at the end of the bucket, whatever the documents say, and a refused fetch makes no network call", async () => {
    const mine = peerOf(11);
    const bad = () => {
      const id = freshClientId();
      scripted.put(id, jsonAnswer(documentOf(id, { client_secret: "x" })));
      return id;
    };
    expect(await consentFor(bad(), mine)).toBe(false);
    await oneTokenLeft("cimd_fetch_ip");
    expect(await consentFor(bad(), mine)).toBe(false);
    expect(scripted.calls).toHaveLength(2);
    const next = freshClientId();
    valid(next);
    expect(await consentFor(next, mine)).toBe(false);
    expect(scripted.calls).toHaveLength(2);
    const elsewhere = freshClientId();
    valid(elsewhere);
    expect(await consentFor(elsewhere, peerOf(12))).toBe(true);
  });
});

describe("fetches from one host", () => {
  const { scripted, consentFor, valid, oneTokenLeft } = limitsWorld();

  it("stop at the end of the bucket, from any address, and a refused fetch makes no network call", async () => {
    const ids = [0, 1, 2].map((i) => `https://busy.example.test/client-${i}.json`);
    for (const id of ids) valid(id);
    expect(await consentFor(ids[0] as string, peerOf(20))).toBe(true);
    await oneTokenLeft("cimd_fetch_host");
    expect(await consentFor(ids[1] as string, peerOf(21))).toBe(true);
    expect(await consentFor(ids[2] as string, peerOf(22))).toBe(false);
    expect(scripted.callsTo(ids[2] as string)).toBe(0);
  });
});

describe("fetches from everywhere", () => {
  const { scripted, consentFor, valid, oneTokenLeft } = limitsWorld();

  it("stop at the end of the bucket and a refused fetch makes no network call", async () => {
    const [a, b, c] = [freshClientId(), freshClientId(), freshClientId()] as const;
    for (const id of [a, b, c]) valid(id);
    expect(await consentFor(a, peerOf(50))).toBe(true);
    await oneTokenLeft("cimd_fetch_global");
    expect(await consentFor(b, peerOf(51))).toBe(true);
    expect(await consentFor(c, peerOf(52))).toBe(false);
    expect(scripted.calls).toHaveLength(2);
  });
});
