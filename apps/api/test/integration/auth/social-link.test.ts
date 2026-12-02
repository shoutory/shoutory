import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Fixture, Jar, ORIGIN, startFixture } from "./harness.js";
import {
  accountsOf,
  auditActions,
  bare,
  callback,
  codeOf,
  configure,
  login,
  sessionCookieOf,
  start,
} from "./social-fake.js";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
  await configure(fx, "google");
  await configure(fx, "github");
});
afterAll(() => fx.close());
beforeEach(() => fx.social.install());
afterEach(() => fx.social.restore());

let counter = 0;
const unique = (prefix: string) => `${prefix}-${++counter}@example.test`;

/** A recent password check for the newest session of the user, as a person who signed in with a password has. */
const grantStepUp = (email: string) =>
  fx.admin((client) =>
    client.query(
      `SELECT app.step_up_record(s.id, s.user_id, 'password')
         FROM auth.session s JOIN auth."user" u ON u.id = s.user_id
        WHERE u.email = $1 ORDER BY s.created_at DESC LIMIT 1`,
      [email],
    ),
  );

const googleUser = async (email: string) => {
  fx.social.google.set(`code-${++counter}`, { sub: `sub-${counter}`, email, email_verified: true });
  const { jar } = await login(fx, "google", `code-${counter}`);
  return jar;
};
const githubFor = (email: string, code: string) =>
  fx.social.github.set(code, { id: 5000 + ++counter, emails: [{ email, primary: true, verified: true }] });

const list = async (jar: Jar) => {
  const answer = await fx.request("/api/auth/social/accounts", { headers: jar.header });
  return {
    status: answer.status,
    body: await bare<{ accounts: Array<Record<string, unknown>>; can_unlink: boolean }>(answer),
  };
};
const unlink = (jar: Jar, accountId: string) =>
  fx.request("/api/auth/social/unlink", { body: { accountId }, headers: jar.header });
const idOf = async (jar: Jar, provider: string) =>
  String((await list(jar)).body.accounts.find((account) => account.provider === provider)?.id);

describe("the linked accounts list", () => {
  it("answers only the id, the provider and the link time, and says whether one may be unlinked", async () => {
    const email = unique("list");
    const signedIn = new Jar(await fx.signedIn(email));
    githubFor(email, "code-list-1");
    await login(fx, "github", "code-list-1", signedIn);
    const { status, body } = await list(signedIn);
    expect(status).toBe(200);
    expect(body.accounts).toHaveLength(1);
    expect(Object.keys(body.accounts[0] ?? {}).sort()).toEqual(["id", "linked_at", "provider"]);
    expect(body.can_unlink).toBe(true);
  });

  it("needs a session", async () => {
    expect((await fx.request("/api/auth/social/accounts")).status).toBe(401);
  });
});

describe("linking a provider from a signed-in browser", () => {
  it("link needs a session and a recent step-up", async () => {
    const email = unique("link-step");
    const jar = await googleUser(email);
    const anonymous = await fx.request("/api/auth/social/link", { body: { provider: "github" } });
    expect(anonymous.status).toBe(401);
    const without = await fx.request("/api/auth/social/link", {
      body: { provider: "github" },
      headers: jar.header,
    });
    expect([without.status, await codeOf(without)]).toEqual([403, "step_up_required"]);
  });

  it("links the same email once with the browser's session, writes an audit row and signs nobody in again", async () => {
    const email = unique("link-ok");
    const jar = new Jar(await fx.signedIn(email));
    githubFor(email, "code-link-ok");
    const sessions = await fx.sessionCount(email);
    const started = await fx.request("/api/auth/social/link", {
      body: { provider: "github" },
      headers: jar.header,
    });
    expect(started.status).toBe(200);
    jar.add(started);
    const url = new URL(String((await bare(started)).url));
    const back = await callback(
      fx,
      "github",
      { code: "code-link-ok", state: url.searchParams.get("state") ?? "" },
      jar,
    );
    expect(new URL(back.headers.get("location") ?? "", ORIGIN).pathname).toBe("/auth/social/done");
    expect((await accountsOf(fx, email)).map((row) => row.provider_id).sort()).toEqual([
      "credential",
      "github",
    ]);
    expect(await fx.sessionCount(email)).toBe(sessions);
    const rows = await auditActions(fx, email);
    expect(rows.filter((row) => row.action === "auth.social_link")).toHaveLength(1);
  });
});

describe("linking, what is refused", () => {
  it("a different email is not linked", async () => {
    const email = unique("link-other");
    const jar = new Jar(await fx.signedIn(email));
    githubFor(unique("someone-else"), "code-link-other");
    const started = await fx.request("/api/auth/social/link", {
      body: { provider: "github" },
      headers: jar.header,
    });
    jar.add(started);
    const url = new URL(String((await bare(started)).url));
    const back = await callback(
      fx,
      "github",
      { code: "code-link-other", state: url.searchParams.get("state") ?? "" },
      jar,
    );
    expect(new URL(back.headers.get("location") ?? "", ORIGIN).pathname).toBe("/auth/social/error");
    expect((await accountsOf(fx, email)).map((row) => row.provider_id)).toEqual(["credential"]);
  });

  it("a link callback from another browser or after sign-out is refused", async () => {
    const email = unique("link-browser");
    // A provider sign-in is the session here: it costs no password hash, and the step-up is recorded directly.
    const jar = await googleUser(email);
    await grantStepUp(email);
    githubFor(email, "code-link-browser");
    const started = await fx.request("/api/auth/social/link", {
      body: { provider: "github" },
      headers: jar.header,
    });
    jar.add(started);
    const state = new URL(String((await bare(started)).url)).searchParams.get("state") ?? "";
    const stranger = await callback(fx, "github", { code: "code-link-browser", state }, new Jar());
    await fx.request("/api/auth/sign-out", { body: {}, headers: jar.header });
    const signedOut = new Jar(
      (jar.header.cookie ?? "")
        .split("; ")
        .filter((pair) => !pair.startsWith("__Host-shoutory_session="))
        .join("; "),
    );
    const after = await callback(fx, "github", { code: "code-link-browser", state }, signedOut);
    for (const response of [stranger, after]) {
      expect(new URL(response.headers.get("location") ?? "", ORIGIN).pathname).toBe("/auth/social/error");
      expect(sessionCookieOf(response)).toBeUndefined();
    }
    expect((await accountsOf(fx, email)).map((row) => row.provider_id)).toEqual(["google"]);
  });
});

describe("unlinking", () => {
  it("unlink needs a session and a recent step-up", async () => {
    const email = unique("unlink-step");
    const jar = await googleUser(email);
    const id = await idOf(jar, "google");
    expect((await fx.request("/api/auth/social/unlink", { body: { accountId: id } })).status).toBe(401);
    const without = await unlink(jar, id);
    expect([without.status, await codeOf(without)]).toEqual([403, "step_up_required"]);
    expect(await idOf(jar, "google")).toBe(id);
  });

  it("unlinking the last sign-in method is refused", async () => {
    const email = unique("unlink-last");
    const jar = await googleUser(email);
    await grantStepUp(email);
    const answer = await unlink(jar, await idOf(jar, "google"));
    expect([answer.status, await codeOf(answer)]).toEqual([409, "conflict"]);
    expect((await accountsOf(fx, email)).map((row) => row.provider_id)).toEqual(["google"]);
    expect((await list(jar)).body.can_unlink).toBe(false);
  });

  it("a password plus one provider unlinks, and the unlink is audited", async () => {
    const email = unique("unlink-ok");
    const jar = new Jar(await fx.signedIn(email));
    githubFor(email, "code-unlink-ok");
    await login(fx, "github", "code-unlink-ok", jar);
    await grantStepUp(email);
    const answer = await unlink(jar, await idOf(jar, "github"));
    expect(answer.status).toBe(200);
    expect((await accountsOf(fx, email)).map((row) => row.provider_id)).toEqual(["credential"]);
    expect((await auditActions(fx, email)).filter((row) => row.action === "auth.social_unlink")).toHaveLength(
      1,
    );
  });
});

describe("unlinking, what is refused", () => {
  const accountId = (email: string, provider: string) =>
    fx.admin(async (client) =>
      String(
        (
          await client.query(
            `SELECT a.id FROM auth.account a JOIN auth."user" u ON u.id = a.user_id
              WHERE u.email = $1 AND a.provider_id = $2`,
            [email, provider],
          )
        ).rows[0]?.id,
      ),
    );
  const stillThere = (id: string) =>
    fx.admin(async (client) =>
      Number((await client.query("SELECT count(*) FROM auth.account WHERE id = $1", [id])).rows[0].count),
    );

  it.each([
    ["another person's account id", async (_actor: string) => accountId((await victim()).email, "google")],
    ["the password row", async (actor: string) => accountId(actor, "credential")],
  ])("%s is refused and kept", async (_name, target) => {
    const actor = unique("unlink-actor");
    const jar = new Jar(await fx.signedIn(actor));
    const code = `code-actor-${counter}`;
    githubFor(actor, code);
    await login(fx, "github", code, jar);
    await grantStepUp(actor);
    const id = await target(actor);
    const answer = await unlink(jar, id);
    expect([answer.status, await codeOf(answer)]).toEqual([400, "validation_failed"]);
    expect(await stillThere(id)).toBe(1);
  });

  it("two concurrent unlinks leave one method", async () => {
    const email = unique("unlink-race");
    await googleUser(email);
    const code = `code-race-${counter}`;
    githubFor(email, code);
    // A second browser links the other provider by the same verified email, so both sessions stay.
    const second = (await login(fx, "github", code)).jar;
    await grantStepUp(email);
    const ids = [await accountId(email, "google"), await accountId(email, "github")];
    const answers = await Promise.all(ids.map((id) => unlink(second, id)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(await accountsOf(fx, email)).toHaveLength(1);
  });
});

async function victim(): Promise<{ email: string }> {
  const email = unique("unlink-victim");
  await googleUser(email);
  return { email };
}
