import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  approve,
  authorize,
  consent,
  grantRows,
  type OAuthWorld,
  queryOf,
  raw,
  seedClient,
  startOAuthWorld,
} from "../../support/oauth-world.js";

let w: OAuthWorld;
let clientId: string;
let skewMs = 0;
beforeAll(async () => {
  w = await startOAuthWorld(() => Date.now() + skewMs);
  clientId = await seedClient(w, { scopes: ["posts:read", "webhooks:manage", "offline_access"] });
}, 90_000);
afterAll(() => w.fx.close());

const started = async (scope = "posts:read") => queryOf(await authorize(w, w.owner, { clientId, scope }));
const wrote = async () => (await grantRows(w, clientId)).length;

describe("the consent POST", () => {
  it("writes one grant per chosen workspace and one plugin consent for the client and user", async () => {
    const answer = await consent(w, {
      oauthQuery: await started(),
      cookie: w.owner.cookie,
      workspaceIds: [w.wsA, w.wsB],
    });
    expect(answer.status).toBe(200);
    expect(new URL(((await answer.json()) as { url: string }).url).searchParams.get("code")).toBeTruthy();
    const grants = await grantRows(w, clientId);
    expect(grants.map((g) => g.workspace_id).sort()).toEqual([w.wsA, w.wsB].sort());
    expect(grants.every((g) => g.user_id === w.owner.id && g.revoked_at === null)).toBe(true);
    const consents = await w.fx.admin(
      async (a) =>
        (await a.query("SELECT count(*)::int AS n FROM auth.oauth_consent WHERE client_id = $1", [clientId]))
          .rows[0].n as number,
    );
    expect(consents).toBe(1);
  });

  it.each([
    [
      "a foreign Origin",
      () => ({
        headers: { origin: "https://evil.example.test", "sec-fetch-site": "cross-site" },
        cookie: w.owner.cookie as string | undefined,
      }),
    ],
    ["a missing session", () => ({ headers: {}, cookie: undefined as string | undefined })],
  ])("consent POST refused for %s, and no grant is written", async (_name, make) => {
    const before = await wrote();
    const { headers, cookie } = make();
    const answer = await consent(w, { oauthQuery: await started(), workspaceIds: [w.wsA], headers, cookie });
    expect([401, 403]).toContain(answer.status);
    expect(await wrote()).toBe(before);
  });
});

describe("the consent POST refuses a changed or oversized request", () => {
  it.each([
    [
      "a scope appended to the signed request",
      (q: string) => q.replace("scope=posts%3Aread", "scope=posts%3Aread+webhooks%3Amanage"),
    ],
    [
      "the resource changed",
      (q: string) => q.replace(/resource=[^&]*/, "resource=https%3A%2F%2Fapp.example.test%2Fmcp"),
    ],
    ["the signature removed", (q: string) => q.replace(/&?sig=[^&]*/, "")],
  ])("a tampered oauth_query (%s) is refused and no grant is written", async (_name, tamper) => {
    const before = await wrote();
    const query = await started();
    expect(tamper(query)).not.toBe(query);
    const answer = await consent(w, {
      oauthQuery: tamper(query),
      cookie: w.owner.cookie,
      workspaceIds: [w.wsA],
    });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(await wrote()).toBe(before);
  });

  it.each([
    ["a workspace the user is not a member of", { workspaceIds: ["other"] }],
    ["a workspace of another organization", { workspaceIds: ["other", "wsA"] }],
    ["a workspace id that is not a workspace", { workspaceIds: ["00000000-0000-7000-8000-000000000001"] }],
    ["scopes beyond what the client asked for", { scope: "posts:read webhooks:manage" }],
  ])("a consent naming %s is refused, and no grant is written", async (_name, over) => {
    const before = await wrote();
    const ids = ("workspaceIds" in over ? over.workspaceIds : ["wsA"]).map((id) =>
      id === "other" ? w.other : id === "wsA" ? w.wsA : id,
    );
    const answer = await consent(w, {
      oauthQuery: await started(),
      cookie: w.owner.cookie,
      workspaceIds: ids,
      ...("scope" in over ? { scope: over.scope } : {}),
    });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(await wrote()).toBe(before);
  });
});

describe("a signed request whose scope the client no longer has registered", () => {
  it("is refused by the grant definer and writes no grant", async () => {
    const narrowed = await seedClient(w, { scopes: ["posts:read", "webhooks:manage"] });
    const query = queryOf(
      await authorize(w, w.owner, { clientId: narrowed, scope: "posts:read webhooks:manage" }),
    );
    await w.fx.admin((a) =>
      a.query("UPDATE auth.oauth_client SET scopes = '{posts:read}' WHERE client_id = $1", [narrowed]),
    );
    const answer = await consent(w, { oauthQuery: query, cookie: w.owner.cookie, workspaceIds: [w.wsA] });
    expect(answer.status).toBe(404);
    expect((await grantRows(w, narrowed)).length).toBe(0);
  });
});

describe("the age of an authorization request", () => {
  afterEach(() => {
    skewMs = 0;
  });

  it("a request just under 10 minutes old is accepted", async () => {
    const oauthQuery = await started();
    skewMs = 10 * 60_000 - 1_000;
    const answer = await consent(w, { oauthQuery, cookie: w.owner.cookie, workspaceIds: [w.wsA] });
    expect(answer.status).toBe(200);
  });

  it("a request over 10 minutes old is refused and writes no grant", async () => {
    const other = await seedClient(w, { scopes: ["posts:read"] });
    const oauthQuery = queryOf(await authorize(w, w.owner, { clientId: other, scope: "posts:read" }));
    skewMs = 10 * 60_000 + 1_000;
    const answer = await consent(w, { oauthQuery, cookie: w.owner.cookie, workspaceIds: [w.wsA] });
    expect(answer.status).toBe(400);
    expect(await grantRows(w, other)).toEqual([]);
  });
});

describe("what an Editor may consent to", () => {
  const listed = async () => {
    const answer = await raw(w, "/.well-known/oauth-protected-resource/api/v1");
    return ((await answer.json()) as { scopes_supported: string[] }).scopes_supported;
  };

  it("posts:delete is refused to an Editor on the consent screen, and no grant is written", async () => {
    const app = await seedClient(w, { scopes: ["posts:read", "posts:delete"] });
    const approved = await approve(w, w.editor, {
      clientId: app,
      workspaceIds: [w.wsA],
      scope: "posts:read posts:delete",
    });
    expect(approved.answer.status).toBe(403);
    expect(await grantRows(w, app)).toEqual([]);
  });

  // The screen has no tick per scope, so leaving the deciding scope out means the app does not ask for it.
  it("an Editor can consent to every scope the resource metadata lists, approvals:decide left out", async () => {
    const all = await listed();
    expect(all).not.toContain("posts:delete");
    const asked = all.filter((scope) => scope !== "approvals:decide");
    const app = await seedClient(w, { scopes: asked });
    const approved = await approve(w, w.editor, {
      clientId: app,
      workspaceIds: [w.wsA],
      scope: asked.join(" "),
    });
    expect(approved.code).not.toBe("");
    expect((await grantRows(w, app))[0]?.scopes.toSorted()).toEqual(asked.toSorted());
  });
});

describe("posts:delete asks the person to sign in again", () => {
  const age = (by: string) =>
    w.fx.admin((a) => a.query(`UPDATE app.session_step_ups SET at = at + interval '${by}'`));

  it.each<[string, "owner" | "editor", string]>([
    ["an Owner is asked for a step-up", "owner", "step_up_required"],
    ["an Editor is refused outright, and not asked first", "editor", "forbidden"],
  ])("%s, and no grant is written", async (_name, who, code) => {
    const app = await seedClient(w, { scopes: ["posts:read", "posts:delete"] });
    const asked = await authorize(w, w[who], { clientId: app, scope: "posts:read posts:delete" });
    await age("-11 minutes");
    const answer = await consent(w, {
      oauthQuery: queryOf(asked),
      cookie: w[who].cookie,
      workspaceIds: [w.wsA],
    });
    await age("11 minutes");
    const body = (await answer.json()) as { error?: { code?: string } };
    expect([answer.status, body.error?.code]).toEqual([403, code]);
    expect(await grantRows(w, app)).toEqual([]);
  });

  it("an Owner with a fresh sign-in gets the grant", async () => {
    const app = await seedClient(w, { scopes: ["posts:read", "posts:delete"] });
    const approved = await approve(w, w.owner, {
      clientId: app,
      workspaceIds: [w.wsA],
      scope: "posts:read posts:delete",
    });
    expect(approved.answer.status).toBe(200);
    expect((await grantRows(w, app))[0]?.scopes).toContain("posts:delete");
  });
});

describe("Deny", () => {
  it("Deny leaves no grant and no code", async () => {
    const before = await wrote();
    const answer = await consent(w, {
      oauthQuery: await started(),
      cookie: w.owner.cookie,
      accept: false,
      workspaceIds: [w.wsA],
    });
    const url = new URL(((await answer.json()) as { url: string }).url);
    expect([url.searchParams.get("error"), url.searchParams.get("code")]).toEqual(["access_denied", null]);
    expect(await wrote()).toBe(before);
  });
});
