import { NIL_SCOPE, open, type StoredSecret } from "@shoutory/core/crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import { type Fixture, Jar, keys, ORIGIN, startFixture } from "./harness.js";
import {
  bare,
  CANARY,
  callback,
  codeOf,
  configure,
  freshOwner,
  ownerSession,
  sessionCookieOf,
  start,
} from "./social-fake.js";

const SECRET_VALUE = "canary-client-secret-marker";
const CLIENT = "client-id-for-admin-test-1";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
  await ownerSession(fx);
});
afterAll(() => fx.close());
beforeEach(() => fx.social.install());
afterEach(() => fx.social.restore());

const put = (id: string, body: unknown, cookie: string) =>
  fx.request(`/api/v1/admin/social-providers/${id}`, { method: "PUT", body, headers: { cookie } });
const settings = (key: string) =>
  fx.admin(
    async (client) =>
      (await client.query("SELECT value FROM app.instance_settings WHERE key = $1", [key])).rows[0]?.value,
  );

const storedOf = (envelope: Record<string, string | number>): StoredSecret => ({
  formatVersion: Number(envelope.formatVersion),
  keyId: String(envelope.keyId),
  iv: Buffer.from(String(envelope.iv), "base64"),
  ciphertext: Buffer.from(String(envelope.ciphertext), "base64"),
  tag: Buffer.from(String(envelope.tag), "base64"),
  wrapIv: Buffer.from(String(envelope.wrapIv), "base64"),
  wrapTag: Buffer.from(String(envelope.wrapTag), "base64"),
  wrappedDek: Buffer.from(String(envelope.wrappedDek), "base64"),
});

describe("the operator route that saves a provider's credentials", () => {
  it("a person who is not an instance admin is told nothing", async () => {
    const stranger = await fx.signedIn("social-stranger-1@example.test");
    const answer = await put("google", { client_id: CLIENT, client_secret: SECRET_VALUE }, stranger);
    expect([answer.status, await codeOf(answer)]).toEqual([404, "not_found"]);
    expect(await settings("social_google_client_id")).toBeUndefined();
    // The refusal above is the route's own, not a missing route: the owner's save is accepted.
    expect((await configure(fx, "google", { clear: true })).status).toBe(200);
  });

  it("an admin without a recent step-up is asked for one", async () => {
    const owner = await ownerSession(fx);
    await fx.admin((client) =>
      client.query("UPDATE app.session_step_ups SET at = clock_timestamp() - interval '11 minutes'"),
    );
    const answer = await put("google", { client_id: CLIENT, client_secret: SECRET_VALUE }, owner);
    expect([answer.status, await codeOf(answer)]).toEqual([403, "step_up_required"]);
    expect(await settings("social_google_client_id")).toBeUndefined();
  });

  it.each([
    ["an unknown provider", "apple", { client_id: CLIENT, client_secret: SECRET_VALUE }],
    ["an unknown field", "google", { client_id: CLIENT, client_secret: SECRET_VALUE, scope: "x" }],
    ["a client id with no secret", "google", { client_id: CLIENT }],
    ["a client id that is too long", "google", { client_id: "c".repeat(513), client_secret: SECRET_VALUE }],
    ["a secret that is too long", "google", { client_id: CLIENT, client_secret: "s".repeat(1025) }],
  ])("%s is refused and writes nothing", async (_name, id, body) => {
    const answer = await put(id, body, await freshOwner(fx));
    expect([answer.status, await codeOf(answer)]).toEqual([400, "validation_failed"]);
    expect(await settings("social_google_client_id")).toBeUndefined();
  });
});

describe("the saved credentials", () => {
  it("seal the secret under its kind and key, keep the client id readable and answer only whether it is configured", async () => {
    const saved = await configure(fx, "google", { clientId: CLIENT, clientSecret: SECRET_VALUE });
    expect([saved.status, await bare(saved)]).toEqual([200, { data: { configured: true } }]);
    expect(await settings("social_google_client_id")).toBe(CLIENT);
    const envelope = (await settings("social_google_client_secret")) as Record<string, string | number>;
    const stored = storedOf(envelope);
    const aad = {
      formatVersion: 1,
      scopeId: NIL_SCOPE,
      ownerId: "social_google_client_secret",
      credentialKind: "social_client_secret",
      generation: Number(envelope.generation),
    } as const;
    expect(open(stored, aad, keys).expose()).toBe(SECRET_VALUE);
    expect(JSON.stringify(envelope)).not.toContain(SECRET_VALUE);
    expect(() => open(stored, { ...aad, ownerId: "social_github_client_secret" }, keys)).toThrow();
  });

  it("are never in the admin settings read, whole or by key", async () => {
    await configure(fx, "github", { clientId: CLIENT, clientSecret: SECRET_VALUE });
    const owner = await freshOwner(fx);
    const text = await (await fx.request("/api/v1/admin/settings", { headers: { cookie: owner } })).text();
    expect(text).toContain("signup_enabled");
    expect(text).not.toContain("client_secret");
    expect(leaks(text, [SECRET_VALUE])).toEqual([]);
    const sealed = JSON.stringify(await settings("social_github_client_secret"));
    expect(text).not.toContain(sealed.slice(2, 40));
  });

  it("are audited by key and whether they are configured, and nothing of the value", async () => {
    await configure(fx, "google", { clientId: CLIENT, clientSecret: SECRET_VALUE });
    await configure(fx, "google", { clear: true });
    const rows = await fx.admin(
      async (client) =>
        (
          await client.query(
            "SELECT action, metadata FROM app.audit_logs WHERE metadata->>'key' LIKE 'social_google_%' ORDER BY at, id",
          )
        ).rows as Array<{ action: string; metadata: Record<string, unknown> }>,
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(Object.keys(row.metadata).sort()).toEqual(["configured", "key"]);
      expect(JSON.stringify(row)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(row)).not.toContain(CLIENT);
    }
    expect(rows.at(-1)?.metadata.configured).toBe(false);
    expect(await settings("social_google_client_secret")).toBeUndefined();
  });
});

describe("a provider's values never leave the process", () => {
  it("the client secret and every provider token are absent from logs, answers, cookies, audit rows, the outbox and the account table in every form", async () => {
    await configure(fx, "google", { clientId: CLIENT, clientSecret: SECRET_VALUE });
    const email = "social-canary-1@example.test";
    fx.social.google.set("code-canary-1", { sub: "sub-canary-1", email, email_verified: true });
    const jar = new Jar();
    const started = await start(fx, "google", jar);
    const back = await callback(fx, "google", { code: "code-canary-1", state: started.state }, jar);
    jar.add(back);
    expect(back.status).toBe(302);
    expect(Boolean(sessionCookieOf(back))).toBe(true);
    const listed = await fx.request("/api/auth/social/accounts", { headers: jar.header });
    expect(listed.status).toBe(200);
    const answers = [started.response, back, listed];
    const surfaces = [
      ...(await Promise.all(answers.map((answer) => answer.clone().text()))),
      ...answers.map((answer) => [...answer.headers.entries()].join("\n")),
      fx.logged.join(""),
      await fx.admin(async (client) =>
        JSON.stringify([
          (await client.query("SELECT * FROM auth.account")).rows,
          (await client.query("SELECT * FROM auth.verification")).rows,
          (await client.query("SELECT action, metadata FROM app.audit_logs")).rows,
          (await client.query("SELECT recipient, template FROM app.email_outbox")).rows,
        ]),
      ),
    ];
    const canaries = [SECRET_VALUE, CANARY.access, CANARY.refresh, CANARY.idTokenClaim];
    for (const surface of surfaces) expect(leaks(surface, canaries)).toEqual([]);
    expect(started.url.toString()).not.toContain(SECRET_VALUE);
  });
});

describe("the operator read of the providers", () => {
  const read = (cookie: string) => fx.request("/api/v1/admin/social-providers", { headers: { cookie } });

  it("a person who is not an instance admin is told nothing", async () => {
    const stranger = await fx.signedIn("social-reader-1@example.test");
    const answer = await read(stranger);
    expect([answer.status, await codeOf(answer)]).toEqual([404, "not_found"]);
  });

  it("answers each provider's state and the redirect address the sign-in itself sends to the provider", async () => {
    await configure(fx, "google");
    await configure(fx, "github", { clear: true });
    const answer = await read(await freshOwner(fx));
    expect(answer.status).toBe(200);
    const { data } = (await answer.json()) as { data: unknown };
    expect(data).toEqual([
      { id: "google", configured: true, redirect_uri: `${ORIGIN}/api/auth/callback/google` },
      { id: "github", configured: false, redirect_uri: `${ORIGIN}/api/auth/callback/github` },
    ]);
    const started = await start(fx, "google");
    expect(started.url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/google`);
  });
});
