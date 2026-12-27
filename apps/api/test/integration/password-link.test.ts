import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeInstanceAdmin } from "../support/instance-admin.js";
import { seedOrganization, unique, userIdOf } from "../support/tenancy.js";
import { type Fixture, ORIGIN, PASSWORD, startFixture } from "./auth/harness.js";

const CHOSEN = "chosen-password-5678";
type User = { id: string; cookie: string; email: string };
let fx: Fixture;
let bare: ReturnType<Fixture["appNoMail"]>;
let admin: User;

beforeAll(async () => {
  fx = await startFixture();
  bare = fx.appNoMail();
  admin = await account("pw-admin");
  await fx.admin((client) => makeInstanceAdmin(client, admin.id));
});
afterAll(() => fx.close());

async function account(label: string): Promise<User> {
  const email = `${unique(label)}@example.test`;
  const cookie = await fx.signedIn(email);
  return { id: await userIdOf(fx, email), cookie, email };
}
const sql = (text: string, values: unknown[] = []) =>
  fx.admin(async (client) => (await client.query(text, values)).rows);
// The routes that make and use a link have their own limits, which these rows would spend.
const unlimited = () => sql("DELETE FROM app.rate_buckets");

const make = (target: string, by: User = admin, on: typeof bare = bare) =>
  fx.request(
    `/api/v1/admin/users/${target}/password-link`,
    { method: "POST", headers: { cookie: by.cookie, "idempotency-key": unique("pw-key") } },
    on,
  );
const use = (token: string, password = CHOSEN) =>
  fx.request("/api/auth/admin-link", { body: { token, password } }, bare);
const signIn = (email: string, password: string) =>
  fx.request("/api/auth/sign-in/email", { body: { email, password } }, bare);
async function tokenFor(person: User): Promise<string> {
  const made = await make(person.id);
  expect(made.status).toBe(201);
  const { data } = (await made.json()) as { data: { link: string; expires_in_seconds: number } };
  expect(data.expires_in_seconds).toBe(3600);
  expect(data.link).toMatch(new RegExp(`^${ORIGIN}/auth/admin#p\\.[A-Za-z0-9_-]{43}$`));
  return new URL(data.link).hash.slice(1);
}
const reasonOf = async (answer: Response) =>
  ((await answer.json()) as { error: { details?: { reason?: string } } }).error.details?.reason;

const stepUpAged = (minutes: number) =>
  sql("UPDATE app.session_step_ups SET at = at - make_interval(mins => $2) WHERE user_id = $1", [
    admin.id,
    minutes,
  ]);

type Refusal = [string, number, string | undefined, () => Promise<Response>];
const REFUSALS: Refusal[] = [
  [
    "an owner of an organization who is no instance admin",
    404,
    undefined,
    async () => {
      const owner = await account("pw-owner");
      await seedOrganization(fx, owner.id);
      return make((await account("pw-target")).id, owner);
    },
  ],
  [
    "an admin with no recent step-up",
    403,
    undefined,
    async () => {
      await stepUpAged(11);
      const answer = await make((await account("pw-target")).id);
      await stepUpAged(-11);
      return answer;
    },
  ],
  [
    "a server with mail",
    409,
    "mail_set_up",
    async () => make((await account("pw-target")).id, admin, fx.app),
  ],
  [
    "a suspended person",
    409,
    "suspended",
    async () => {
      const person = await account("pw-target");
      await sql('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [person.id]);
      return make(person.id);
    },
  ],
  [
    "an address that signs in through its company",
    409,
    "sso",
    async () => {
      const person = await account("pw-target");
      const domain = person.email.split("@")[1] as string;
      const owner = await account("pw-firm");
      const org = await seedOrganization(fx, owner.id);
      await sql(
        `INSERT INTO app.organization_sso_domains (organization_id, domain, verified_at, enforced)
           VALUES ($1, $2, now(), true)`,
        [org, domain],
      );
      const answer = await make(person.id);
      await sql("DELETE FROM app.organization_sso_domains WHERE organization_id = $1", [org]);
      return answer;
    },
  ],
  ["the admin themself", 409, "self", async () => make(admin.id)],
  [
    "another instance admin",
    409,
    "admin",
    async () => {
      const other = await account("pw-other-admin");
      await fx.admin((client) => makeInstanceAdmin(client, other.id));
      return make(other.id);
    },
  ],
];

describe("who gets a password link", () => {
  beforeAll(unlimited);

  it.each(REFUSALS)("%s gets none", async (_who, status, reason, ask) => {
    const answer = await ask();
    expect(answer.status).toBe(status);
    if (reason !== undefined) expect(await reasonOf(answer)).toBe(reason);
    expect(await sql("SELECT 1 FROM app.admin_links WHERE kind = 'password'")).toHaveLength(0);
  });

  it("an unknown id answers as a suspension of it does", async () => {
    const unknown = "00000000-0000-7000-8000-0000000000aa";
    const suspension = await fx.request(
      `/api/v1/admin/users/${unknown}/suspension`,
      {
        method: "POST",
        headers: { cookie: admin.cookie, "idempotency-key": unique("pw-key") },
        body: { suspended: true },
      },
      bare,
    );
    expect((await make(unknown)).status).toBe(suspension.status);
  });
});

type End = [string, (person: User, token: string) => Promise<unknown>];
const ENDS: End[] = [
  [
    "its maker was suspended",
    () => sql('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [admin.id]),
  ],
  [
    "its maker is no admin any more",
    () => sql("DELETE FROM app.instance_admins WHERE user_id = $1", [admin.id]),
  ],
  ["its person is now an admin", (person) => fx.admin((client) => makeInstanceAdmin(client, person.id))],
  [
    "its person was suspended",
    (person) => sql('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [person.id]),
  ],
  ["it has expired", () => sql("UPDATE app.admin_links SET expires_at = now() - interval '1 minute'")],
  ["it was used", (_person, token) => use(token, "first-password-9999")],
  [
    "its person changed their password",
    (person) =>
      fx.request(
        "/api/auth/change-password",
        {
          body: { currentPassword: PASSWORD, newPassword: "first-password-9999" },
          headers: { cookie: person.cookie },
        },
        bare,
      ),
  ],
  ["a newer one replaced it", (person) => make(person.id)],
];

describe("a password link that must not work", () => {
  beforeAll(unlimited);

  it.each(ENDS)("is refused once %s, and the old password works", async (_what, end) => {
    const person = await account("pw-end");
    const token = await tokenFor(person);
    const used = await end(person, token);
    const answer = await use(token);
    expect(answer.ok).toBe(false);
    const replaced = used instanceof Response && used.status === 200 ? "first-password-9999" : PASSWORD;
    await sql('UPDATE auth."user" SET suspended_at = NULL WHERE id IN ($1, $2)', [admin.id, person.id]);
    await fx.admin((client) => makeInstanceAdmin(client, admin.id));
    expect((await signIn(person.email, replaced)).status).toBe(200);
  });
});

describe("a password link that works", () => {
  beforeAll(unlimited);

  it("sets the password and ends the sessions, and gives no admin right and confirms no address", async () => {
    const person = await account("pw-good");
    await sql('UPDATE auth."user" SET email_verified = false WHERE id = $1', [person.id]);
    const token = await tokenFor(person);
    expect((await use(token)).status).toBe(200);
    const [left] = await sql(
      `SELECT u.email_verified AS confirmed,
         (SELECT count(*) FROM app.instance_admins AS a WHERE a.user_id = u.id)::int AS admin,
         (SELECT count(*) FROM auth.session AS s WHERE s.user_id = u.id)::int AS sessions
       FROM auth."user" AS u WHERE u.id = $1`,
      [person.id],
    );
    expect(left).toEqual({ confirmed: false, admin: 0, sessions: 0 });
    expect((await signIn(person.email, PASSWORD)).status).toBe(401);
    expect((await signIn(person.email, CHOSEN)).status).toBe(200);
    const actions = await sql(
      "SELECT action FROM app.audit_logs WHERE action LIKE '%password_link%' AND resource_id = $1 OR actor_ref = $1",
      [person.id],
    );
    expect(actions.map((row) => row.action)).toEqual(
      expect.arrayContaining(["user.password_link_created", "auth.password_link_used"]),
    );
  });

  it("still asks for the second factor", async () => {
    const enrolled = await fx.enrolled(`${unique("pw-factor")}@example.test`);
    const person = { email: enrolled.email, id: await userIdOf(fx, enrolled.email), cookie: "" };
    expect((await use(await tokenFor(person))).status).toBe(200);
    const answer = await signIn(person.email, CHOSEN);
    expect(await answer.json()).toEqual({ twoFactorRedirect: true });
  });

  it("is not voided by an admin link, nor voids one", async () => {
    const person = await account("pw-both");
    const token = await tokenFor(person);
    const digest = "a".repeat(64);
    await sql("SELECT app.admin_link_create($1, NULL, NULL, 'req-both')", [digest]);
    await tokenFor(await account("pw-second"));
    expect(await sql("SELECT kind FROM app.admin_links WHERE token_digest = $1", [digest])).toEqual([
      { kind: "admin" },
    ]);
    expect((await use(token)).status).toBe(200);
  });
});
