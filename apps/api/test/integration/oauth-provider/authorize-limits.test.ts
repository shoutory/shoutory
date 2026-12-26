import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { authorizeQuery, type OAuthWorld, seedClient, startOAuthWorld } from "../../support/oauth-world.js";

let w: OAuthWorld;
let clientId: string;
beforeAll(async () => {
  w = await startOAuthWorld();
  clientId = await seedClient(w);
}, 90_000);
afterAll(() => w.fx.close());

const FORGED = "__Secure-shoutory.session_token=unknown.value";

const from = (
  address: string,
  path: string,
  cookie?: string,
  headers: Record<string, string> = {},
): Promise<Response> =>
  Promise.resolve(
    w.fx.app.request(
      path,
      { headers: cookie === undefined ? headers : { ...headers, cookie } },
      { incoming: { socket: { remoteAddress: address } } },
    ),
  );
const authorizePath = () => `/api/auth/oauth2/authorize?${authorizeQuery({ clientId })}`;
const ask = (address: string, cookie?: string, headers?: Record<string, string>) =>
  from(address, authorizePath(), cookie, headers);

// Calls until the first refusal. The bucket refills while the calls run, so what passed is bounded by the time
// they took, and the loop gives up a hundred calls past the limit.
async function untilRefused(limit: number, window: number, call: () => Promise<Response>) {
  const started = performance.now();
  for (let passed = 0; passed < limit + 100; passed += 1) {
    const answer = await call();
    if (answer.status === 429) {
      const refilled = Math.ceil(((performance.now() - started) / 1000) * (limit / window));
      return { passed, answer, most: limit + refilled };
    }
  }
  throw new Error(`no call was refused after ${limit + 100}`);
}

const otherBuckets = () =>
  w.fx.admin(
    async (a) =>
      (
        await a.query(
          "SELECT scope, key, tokens FROM app.rate_buckets WHERE scope IN ('ip', 'session_user') ORDER BY 1, 2",
        )
      ).rows,
  );

describe("the authorization requests of a signed-in person", () => {
  const ADDRESS = "192.0.2.10";

  it("stop at sixty a minute before the library runs, and refuse nobody else and nothing else", async () => {
    const library = vi.spyOn(w.fx.auth.library, "handler");
    const before = await otherBuckets();
    const held = await untilRefused(60, 60, () => ask(ADDRESS, w.owner.cookie));
    expect(held.passed).toBeGreaterThanOrEqual(60);
    expect(held.passed).toBeLessThanOrEqual(held.most);
    expect(library).toHaveBeenCalledTimes(held.passed);
    expect(await otherBuckets()).toEqual(before);

    expect((await ask(ADDRESS, w.editor.cookie)).status).toBe(302);
    expect((await from(ADDRESS, "/api/auth/get-session", w.owner.cookie)).status).toBe(200);
    library.mockRestore();
  }, 60_000);

  it("are told to wait on a page that holds nothing they sent and leads nowhere", async () => {
    await untilRefused(60, 60, () => ask(ADDRESS, w.viewer.cookie));
    const uri = "https://evil-redirect-canary.example.test/callback?x=1&y=2";
    const sent = {
      clientId: "evil-client-canary",
      redirectUri: uri,
      scope: "evil-scope-canary",
    };
    const query = new URLSearchParams(authorizeQuery(sent));
    query.set("state", "evil-state-canary");
    const answer = await from(ADDRESS, `/api/auth/oauth2/authorize?${query}`, w.viewer.cookie);

    expect(answer.status).toBe(429);
    expect(Number(answer.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(answer.headers.get("content-type")).toMatch(/^text\/html/);
    expect(answer.headers.get("location")).toBeNull();
    expect(answer.headers.get("refresh")).toBeNull();
    const page = await answer.text();
    expect(page).toMatch(/^<!doctype html>/i);
    expect(page).not.toMatch(/<script|http-equiv="refresh"/i);
    const seen = `${page}\n${[...answer.headers].join("\n")}`;
    for (const form of [
      "evil-client-canary",
      "evil-redirect-canary",
      "evil-scope-canary",
      "evil-state-canary",
      uri,
      encodeURIComponent(uri),
      Buffer.from(uri).toString("base64"),
    ]) {
      expect(seen).not.toContain(form);
    }
  }, 60_000);
});

// [what the request asks for, the page's root, its title, its body]
const PAGES = [
  ["ar", '<html lang="ar" dir="rtl">', "محاولات كثيرة", "انتظر دقيقة، ثم ابدأ من جديد من التطبيق."],
  [
    undefined,
    '<html lang="en" dir="ltr">',
    "Too many attempts",
    "Wait a minute, then start again from the app.",
  ],
] as const;

describe("the page that says to wait", () => {
  const ADDRESS = "192.0.2.30";

  it.each(PAGES)(
    "is in the language the request asks for (%s)",
    async (language, root, title, body) => {
      await untilRefused(60, 60, () => ask(ADDRESS, w.editor.cookie));
      const headers: Record<string, string> = language ? { "accept-language": language } : {};
      const answer = await ask(ADDRESS, w.editor.cookie, headers);
      expect(answer.status).toBe(429);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      const page = await answer.text();
      for (const part of [root, `<title>${title}</title>`, `<h1>${title}</h1>`, `<p>${body}</p>`]) {
        expect(page).toContain(part);
      }
      expect(page).not.toMatch(/<style|\sstyle=|<a\s|<link|<form/i);
    },
    60_000,
  );
});

describe("the authorization requests of an address without a session", () => {
  const ADDRESS = "192.0.2.20";

  it("stop at three hundred a minute, a forged cookie counting as none, and no signed-in person", async () => {
    const before = await otherBuckets();
    const held = await untilRefused(300, 60, () => ask(ADDRESS));
    expect(held.passed).toBeGreaterThanOrEqual(300);
    expect(held.passed).toBeLessThanOrEqual(held.most);
    expect(await otherBuckets()).toEqual(before);

    // Only what came back while these ran may pass: five tokens a second.
    const started = performance.now();
    let passed = 0;
    for (let call = 0; call < 30; call += 1) {
      if ((await ask(ADDRESS, FORGED)).status !== 429) passed += 1;
    }
    expect(passed).toBeLessThanOrEqual(1 + Math.ceil((performance.now() - started) / 200));
    expect(passed).toBeLessThan(30);
    expect((await ask(ADDRESS, w.foreign.cookie)).status).toBe(302);
  }, 90_000);
});
