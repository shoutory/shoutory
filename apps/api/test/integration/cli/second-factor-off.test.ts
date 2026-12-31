import { createRoleLogin, type RoleLogin } from "@shoutory/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../../src/cli/main.js";
import { OidcSim, SIM_CLIENT_SECRET } from "../../support/oidc-sim.js";
import {
  type Enrolled,
  type Fixture,
  freshPeer,
  Jar,
  ORIGIN,
  PASSWORD,
  PEPPER,
  SECRET,
  startFixture,
  env as testEnv,
  tokenOf,
  totpAt,
} from "../auth/harness.js";
import { configure, login, sessionCookieOf } from "../auth/social-fake.js";
import { attempt, company } from "../auth/sso-support.js";

const CHANGED_SECRET = "session-secret-after-change-0123456789abcdef";
const KEK = Buffer.alloc(32, 1).toString("base64");
const sim = await new OidcSim().ready();
const logins: Partial<Record<"app" | "worker" | "auth", RoleLogin>> = {};
let fx: Fixture;
/** The same instance on the same database, started again with another session secret. */
let changed: Fixture;

beforeAll(async () => {
  for (const role of ["app", "worker", "auth"] as const) logins[role] = await createRoleLogin(testEnv, role);
  fx = await startFixture({ ssoFetch: sim.fetch, secrets: [CHANGED_SECRET, SIM_CLIENT_SECRET] });
  await configure(fx, "google");
  const app = fx.appOn(undefined, { sessionSecret: CHANGED_SECRET });
  changed = { ...fx, app, request: (path, init) => fx.request(path, init, app) };
});
afterAll(async () => {
  await fx.close();
  await Promise.all(Object.values(logins).map((one) => one.drop()));
});
beforeEach(() => fx.social.install());
afterEach(() => fx.social.restore());

let counter = 0;
const unique = (tag: string) => `factor-off-${tag}-${++counter}@example.test`;

// The environment a command run inside the app container would have, on the fixture's database and keys.
function cliEnv(): NodeJS.ProcessEnv {
  const roles = ["owner", "app", "worker", "auth", "readonly"] as const;
  const url = (role: (typeof roles)[number]) =>
    role === "owner" || role === "readonly"
      ? `postgres://shoutory_${role}:${role}-test-secret-1@localhost:5432/${fx.db.name}`
      : (logins[role] as RoleLogin).url(fx.db.name);
  return {
    TZ: "UTC",
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: KEK,
    SHOUTORY_HMAC_PEPPER: PEPPER,
    SHOUTORY_SESSION_SECRET: CHANGED_SECRET,
    SHOUTORY_PUBLIC_ORIGIN: ORIGIN,
    ...Object.fromEntries(
      roles.flatMap((role) => [
        [`SHOUTORY_DATABASE_PASSWORD_${role.toUpperCase()}`, `${role}-test-secret-1`],
        [`SHOUTORY_DATABASE_URL_${role.toUpperCase()}`, url(role)],
      ]),
    ),
  };
}

async function turnOff(email: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    stdout: (line: string) => void out.push(line),
    stderr: (line: string) => void err.push(line),
  };
  const code = await run(["account", "second-factor", "off", "--email", email], cliEnv(), io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const withPassword = (on: Fixture, email: string) =>
  on.request("/api/auth/sign-in/email", { body: { email, password: PASSWORD } });

/** What the browser holds after one way in: the answer that opens a session or asks for the second factor. */
interface Arrived {
  readonly answer: Response;
  readonly jar: Jar;
}

type Road = (email: string) => Promise<Arrived>;

const byPassword: Road = async (email) => {
  const answer = await withPassword(changed, email);
  return { answer, jar: new Jar().add(answer) };
};

const byMagicLink: Road = async (email) => {
  const jar = new Jar();
  const peer = freshPeer();
  jar.add(await changed.request("/api/auth/sign-in/magic-link", { body: { email }, peer }));
  const token = tokenOf((await fx.mails(email)).find((mail) => mail.template === "magic_link"));
  const answer = await changed.request("/api/auth/magic-link/confirm", {
    body: { token },
    headers: jar.header,
    peer,
  });
  return { answer, jar: jar.add(answer) };
};

const bySocial: Road = async (email) => {
  const code = `code-${++counter}`;
  fx.social.google.set(code, { sub: `sub-${email}`, email, email_verified: true });
  const { response, jar } = await login(changed, "google", code);
  return { answer: response, jar };
};

const bySso: Road = async (email) => {
  const { response, jar } = await attempt(changed, sim, email, { grant: { sub: `sub-${email}`, email } });
  return { answer: response, jar };
};

/** The address of the person each road can bring in; a company sign-in needs one on the company's domain. */
const plainAddress = async (): Promise<[string, () => Promise<unknown>]> => [unique("road"), async () => 0];
const companyAddress = async (): Promise<[string, () => Promise<unknown>]> => {
  const co = await company(fx);
  const enforce = () =>
    fx.admin((client) =>
      client.query("UPDATE app.organization_sso_domains SET enforced = true WHERE organization_id = $1", [
        co.org,
      ]),
    );
  return [`factor-off-${++counter}@${co.domain}`, enforce];
};

const ROADS: [string, Road, typeof plainAddress][] = [
  ["a password", byPassword, plainAddress],
  ["a magic link", byMagicLink, plainAddress],
  ["a social sign-in", bySocial, plainAddress],
  ["a company sign-in", bySso, companyAddress],
];

/** Whether the app's code, then a recovery code, is refused at the challenge the browser holds. */
async function codesRefused(jar: Jar, enrolled: Enrolled, on: Fixture = changed): Promise<boolean[]> {
  const tries: [string, string][] = [
    ["/api/auth/two-factor/verify-totp", totpAt(enrolled.secret, 1)],
    ["/api/auth/two-factor/verify-backup-code", enrolled.backupCodes[0] ?? ""],
  ];
  const refused: boolean[] = [];
  for (const [path, code] of tries) {
    const done = await on.request(path, { body: { code }, headers: jar.header });
    refused.push(done.status !== 200 && sessionCookieOf(done) === undefined);
  }
  return refused;
}

describe("after the secret changes an enrolled person signs in by the operator's way back, and no sign-in road skips the second factor without it", () => {
  it.each(ROADS)("%s", async (_name, road, address) => {
    const [email, prepare] = await address();
    const enrolled = await fx.enrolled(email);
    await prepare();
    const sessions = await fx.sessionCount(email);
    const held = await road(email);
    expect(sessionCookieOf(held.answer)).toBeUndefined();
    expect(await codesRefused(held.jar, enrolled)).toEqual([true, true]);
    expect(await fx.sessionCount(email)).toBe(sessions);
    const answer = await turnOff(email);
    expect([answer.code, answer.err]).toEqual([0, ""]);
    const back = await road(email);
    expect(sessionCookieOf(back.answer)).toBeDefined();
  });
});

/** The second factor as stored: whether the person has it on, and how many rows of secrets and codes they have. */
const factorOf = (email: string) =>
  fx.admin(async (client) => {
    const found = await client.query(
      `SELECT u.two_factor_enabled AS on, (SELECT count(*)::int FROM auth.two_factor f WHERE f.user_id = u.id) AS rows
       FROM auth."user" u WHERE u.email = $1`,
      [email],
    );
    return found.rows[0] as { on: boolean | null; rows: number };
  });

const written = () =>
  fx.admin(async (client) => {
    const found = await client.query(
      `SELECT (SELECT count(*) FROM app.audit_logs) AS audit, (SELECT count(*) FROM app.email_outbox) AS mail,
         (SELECT count(*) FROM auth.session) AS sessions, (SELECT count(*) FROM auth.two_factor) AS factors`,
    );
    return found.rows[0] as Record<string, string>;
  });

/** The audit rows of changes to the person's second factor, oldest first: those about them, whoever acted. */
const factorChanges = (email: string) =>
  fx.admin(async (client) => {
    const found = await client.query(
      `SELECT l.actor_ref AS actor, u.id::text AS person
       FROM app.audit_logs l JOIN auth."user" u ON u.id::text = l.resource_id
       WHERE u.email = $1 AND l.action = 'auth.factor_change' ORDER BY l.at, l.id`,
      [email],
    );
    return found.rows as { actor: string; person: string }[];
  });

/** Every ending mail queued for the address: the stored rows, and the links they open to. */
const endingMails = async (email: string) => {
  const rows = await fx.admin(async (client) => {
    const found = await client.query(
      "SELECT * FROM app.email_outbox WHERE recipient = $1 AND template = 'second_factor_ended'",
      [email],
    );
    return found.rows;
  });
  const links = (await fx.mails(email)).filter((mail) => mail.template === "second_factor_ended");
  return { count: rows.length, text: JSON.stringify([rows, links]) };
};

describe("the command ends one named person's second factor, writes the audit row and mails them; only the operator can run it; nobody else is touched", () => {
  it("ends the named person's factor and recovery codes and no other person's", async () => {
    const named = await fx.enrolled(unique("named"));
    const other = await fx.enrolled(unique("other"));
    const before = await factorChanges(named.email);
    const answer = await turnOff(named.email.toUpperCase());
    expect([answer.code, answer.err]).toEqual([0, ""]);
    expect(await factorOf(named.email)).toEqual({ on: false, rows: 0 });
    expect(await factorOf(other.email)).toEqual({ on: true, rows: 1 });
    const after = await factorChanges(named.email);
    expect(after).toHaveLength(before.length + 1);
    // The operator did it: the row is about the person and does not say they did.
    expect(after.at(-1)?.actor).not.toBe(after.at(-1)?.person);
    const mail = await endingMails(named.email);
    expect(mail.count).toBe(1);
    expect((await endingMails(other.email)).count).toBe(0);
    const hidden = [named.secret, ...named.backupCodes, SECRET, CHANGED_SECRET, PEPPER, KEK];
    const shown = `${answer.out}\n${answer.err}\n${mail.text}`;
    expect(hidden.filter((value) => shown.includes(value))).toEqual([]);
  });

  it.each([
    ["an address nobody has", async () => unique("nobody")],
    [
      "a person with no second factor",
      async () => {
        const email = unique("plain");
        await fx.signedIn(email);
        return email;
      },
    ],
  ])("%s ends the command in failure, with nothing written and nobody mailed", async (_name, arrange) => {
    const enrolled = await fx.enrolled(unique("control"));
    const email = await arrange();
    const before = await written();
    const answer = await turnOff(email);
    expect(answer.code).not.toBe(0);
    expect(answer.err).not.toBe("");
    expect(await written()).toEqual(before);
    expect((await turnOff(enrolled.email)).code).toBe(0);
  });
});

describe("the command ends every session of that person and no other person's", () => {
  it("signs the named person out everywhere", async () => {
    const named = await fx.enrolled(unique("sessions"));
    const second = await withPassword(fx, named.email);
    const opened = await fx.request("/api/auth/two-factor/verify-totp", {
      body: { code: totpAt(named.secret, 1) },
      headers: new Jar().add(second).header,
    });
    expect(opened.status).toBe(200);
    const other = unique("bystander");
    await fx.signedIn(other);
    const others = await fx.sessionCount(other);
    expect(await fx.sessionCount(named.email)).toBeGreaterThanOrEqual(2);
    expect(others).toBeGreaterThanOrEqual(1);
    expect((await turnOff(named.email)).code).toBe(0);
    expect(await fx.sessionCount(named.email)).toBe(0);
    expect(await fx.sessionCount(other)).toBe(others);
  });

  it("lets no challenge opened before it be finished after it", async () => {
    const named = await fx.enrolled(unique("open-challenge"));
    const other = await fx.enrolled(unique("open-bystander"));
    const held = new Jar().add(await withPassword(fx, named.email));
    const others = new Jar().add(await withPassword(fx, other.email));
    expect((await turnOff(named.email)).code).toBe(0);
    expect(await codesRefused(held, named, fx)).toEqual([true, true]);
    expect(await fx.sessionCount(named.email)).toBe(0);
    const finished = await fx.request("/api/auth/two-factor/verify-totp", {
      body: { code: totpAt(other.secret, 1) },
      headers: others.header,
    });
    expect(finished.status).toBe(200);
  });
});
