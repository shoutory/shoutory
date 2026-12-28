import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintKey } from "../../support/public-posts-world.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../../support/tenancy.js";
import { cookieOf, type Fixture, PASSWORD, startFixture, tokenOf } from "./harness.js";

// The language of the mail a person gets is written when the account is made, from the language of the request, and
// again at each sign-in, until the person chooses one: the chosen one then stays.
let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

const localeOf = async (email: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT p.locale FROM app.user_profiles p JOIN auth."user" u ON u.id = p.user_id WHERE u.email = $1`,
          [email],
        )
      ).rows[0]?.locale as string | undefined,
  );
const language = (value: string | undefined): Record<string, string> =>
  value === undefined ? {} : { "accept-language": value };
const signUp = (email: string, accept?: string) =>
  fx.request("/api/auth/sign-up/email", {
    body: { name: "Test", email, password: PASSWORD },
    headers: language(accept),
  });
const signIn = (email: string, accept?: string) =>
  fx.request("/api/auth/sign-in/email", { body: { email, password: PASSWORD }, headers: language(accept) });
async function verified(email: string, accept?: string): Promise<void> {
  expect((await signUp(email, accept)).status).toBe(200);
  const [mail] = await fx.mails(email);
  expect((await fx.request("/api/auth/verify-email", { body: { token: tokenOf(mail) } })).status).toBe(200);
}

const choose = (headers: Record<string, string>, body: Record<string, unknown>) =>
  fx.request("/api/v1/me/locale", { method: "PUT", headers, body });
const userIdOf = async (email: string): Promise<string> =>
  fx.admin(
    async (client) =>
      (await client.query('SELECT id FROM auth."user" WHERE email = $1', [email])).rows[0].id as string,
  );
// A verified person who chose Arabic from the profile page of an English browser.
async function chosen(email: string): Promise<string> {
  await verified(email, "en");
  const cookie = cookieOf(await signIn(email, "en"));
  expect((await choose({ cookie }, { locale: "ar" })).status).toBe(200);
  return cookie;
}

describe("the language a person chose", () => {
  it("choosing a language writes only the signed-in person's row", async () => {
    const [mine, theirs] = ["locale-mine@example.test", "locale-theirs@example.test"];
    await verified(theirs, "en");
    await verified(mine, "en");
    const cookie = cookieOf(await signIn(mine, "en"));
    expect((await choose({}, { locale: "ar" })).status).toBe(401);
    for (const other of [{ user_id: await userIdOf(theirs) }, { email: theirs }])
      expect((await choose({ cookie }, { locale: "ar", ...other })).status).toBe(400);
    expect(await localeOf(mine)).toBe("en");
    expect((await choose({ cookie }, { locale: "ar" })).status).toBe(200);
    expect([await localeOf(mine), await localeOf(theirs)]).toEqual(["ar", "en"]);
  });

  it("choosing a language is refused to an API key", async () => {
    const owner = await signedUser(fx, "locale-key");
    const org = await seedOrganization(fx, owner.id);
    const ws = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, ws, owner.id, "owner");
    const { key } = await mintKey({ fx, org, ws, owner }, ["posts:read"]);
    expect((await choose({ authorization: `Bearer ${key}` }, { locale: "ar" })).status).toBe(401);
  });

  it("no sign-in or new session changes a chosen language", async () => {
    const email = "locale-kept@example.test";
    await chosen(email);
    expect(cookieOf(await signIn(email, "en-US"))).not.toBe("");
    expect(await localeOf(email)).toBe("ar");
    const asked = await fx.request("/api/auth/sign-in/magic-link", {
      body: { email },
      headers: language("en"),
    });
    const [mail] = await fx.mails(email);
    // The link works only in the browser that asked for it.
    const confirmed = await fx.request("/api/auth/magic-link/confirm", {
      body: { token: tokenOf(mail) },
      headers: { cookie: cookieOf(asked), ...language("en") },
    });
    expect(cookieOf(confirmed)).not.toBe("");
    expect(await localeOf(email)).toBe("ar");
    const id = await userIdOf(email);
    await fx.admin((client) => client.query("SELECT app.user_locale_set($1, 'en')", [id]));
    expect(await localeOf(email)).toBe("ar");
  });
});

describe("the mail of a person who chose", () => {
  it.each([
    ["reset", "/api/auth/request-password-reset"],
    ["magic link", "/api/auth/sign-in/magic-link"],
  ])("a %s mail uses the chosen language and answers as for an unknown address", async (name, path) => {
    const email = `locale-${name.replaceAll(" ", "-")}@example.test`;
    await chosen(email);
    const ask = async (address: string) => {
      const answer = await fx.request(path, { body: { email: address }, headers: language("en") });
      return { status: answer.status, body: await answer.text() };
    };
    const known = await ask(email);
    expect(known).toEqual(await ask(`nobody-${email}`));
    const [mail] = await fx.mails(email);
    expect(mail?.locale).toBe("ar");
  });

  it("the notice that an account already exists uses the chosen language", async () => {
    const email = "locale-exists@example.test";
    await chosen(email);
    expect((await signUp(email, "en")).status).toBe(200);
    await expect.poll(async () => (await fx.mails(email))[0]?.template).toBe("existing_account_notice");
    expect((await fx.mails(email))[0]?.locale).toBe("ar");
  });
});

describe("the language in the session answer", () => {
  const sessionLocale = async (cookie: string) => {
    const answer = await fx.request("/api/auth/get-session", { headers: { cookie } });
    return ((await answer.json()) as { data: { user: { locale: unknown } } }).data.user.locale;
  };

  it("is the signed-in person's own chosen one, and null for a person who never chose", async () => {
    const chose = await chosen("locale-session-chose@example.test");
    const email = "locale-session-never@example.test";
    await verified(email, "ar");
    expect(await sessionLocale(chose)).toBe("ar");
    expect(await sessionLocale(cookieOf(await signIn(email, "ar")))).toBeNull();
  });
});

describe("the language written at sign-up", () => {
  it.each([
    ["ar", "ar"],
    ["ar-EG,en;q=0.8", "ar"],
    ["en-GB,ar;q=0.9", "en"],
    ["fr, de", "en"],
    [undefined, "en"],
  ])("a request in %j gives the account the language %s", async (accept, expected) => {
    const email = `locale-up-${String(accept).replaceAll(/\W/g, "").toLowerCase()}@example.test`;
    expect((await signUp(email, accept)).status).toBe(200);
    expect(await localeOf(email)).toBe(expected);
  });

  it("an address that already has an account keeps its language when someone signs up with it again", async () => {
    const email = "locale-again@example.test";
    await signUp(email, "ar");
    await signUp(email, "en");
    expect(await localeOf(email)).toBe("ar");
  });
});

describe("the language written at sign-in", () => {
  it("follows the request of each sign-in for a person who never chose", async () => {
    const email = "locale-in@example.test";
    await verified(email, "en");
    expect(await localeOf(email)).toBe("en");
    expect(cookieOf(await signIn(email, "ar"))).not.toBe("");
    expect(await localeOf(email)).toBe("ar");
    expect(cookieOf(await signIn(email, "en-US"))).not.toBe("");
    expect(await localeOf(email)).toBe("en");
  });

  it("a refused sign-in changes nothing", async () => {
    const email = "locale-refused@example.test";
    await verified(email, "ar");
    const refused = await fx.request("/api/auth/sign-in/email", {
      body: { email, password: "wrong-password-1234" },
      headers: language("en"),
    });
    expect(cookieOf(refused)).toBe("");
    expect(await localeOf(email)).toBe("ar");
  });
});
