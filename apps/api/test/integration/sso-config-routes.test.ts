import { SealedSecret } from "@shoutory/core/crypto";
import { pepperVersion } from "@shoutory/core/crypto/digest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { challengeValue } from "../../src/auth/sso/domains.js";
import { leaks } from "../support/canary.js";
import { addOrganizationMember, seedOrganization, signedUser } from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string; email: string };
const CANARY = "sso-client-secret-canary-7c41e9";

let fx: Fixture;
let org: string;
let owner: User;
let admin: User;
let second: User;
let domainId: string | undefined;
// What the domain's name answers with when it is looked up.
let published: string[] = [];

beforeAll(async () => {
  fx = await startFixture({ secrets: [CANARY], ssoResolveTxt: async () => published });
  const make = async (label: string): Promise<User> => {
    const email = `${label}-sso-cfg@example.test`;
    return { ...(await signedUser(fx, `${label}-sso-cfg`)), email };
  };
  owner = await make("owner");
  org = await seedOrganization(fx, owner.id);
  admin = await make("admin");
  await addOrganizationMember(fx, org, admin.id, "admin");
  second = await make("second");
  await addOrganizationMember(fx, org, second.id, "owner");
});
afterAll(() => fx.close());

// Made inside a test, so a missing table fails that test and not the whole file's set-up.
async function ensureDomain(): Promise<void> {
  if (domainId !== undefined) return;
  domainId = String(
    (
      await fx.admin((client) =>
        client.query(
          `INSERT INTO app.organization_sso_domains (organization_id, domain)
           VALUES ($1, 'cfg.example.test') RETURNING id`,
          [org],
        ),
      )
    ).rows[0].id,
  );
}

const base = () => `/api/v1/organizations/${org}/sso`;
const send = (who: User, method: string, path: string, body?: Record<string, unknown>) =>
  fx.request(`${base()}${path}`, { method, headers: { cookie: who.cookie }, ...(body ? { body } : {}) });
const codeOf = async (answer: Response) =>
  ((await answer.clone().json()) as { error?: { code?: string } }).error?.code;
const age = (who: User, interval: string) =>
  fx.admin((client) =>
    client.query("UPDATE app.session_step_ups SET at = clock_timestamp() - $2::interval WHERE user_id = $1", [
      who.id,
      interval,
    ]),
  );

const PROVIDER = {
  issuer: "https://idp.fixture.example",
  client_id: "client-fixture-1",
  client_secret: CANARY,
  groups_claim: "groups",
  admin_mapping_enabled: false,
};

// Every write of the panel: its method, its path and a body that passes the schema.
const WRITES: [string, string, () => string, () => Record<string, unknown>][] = [
  ["save the provider", "PUT", () => "/provider", () => PROVIDER],
  ["add a domain", "POST", () => "/domains", () => ({ domain: "added.example.test" })],
  ["check a domain", "POST", () => `/domains/${domainId}/check`, () => ({})],
  ["require company sign-in", "PUT", () => `/domains/${domainId}/enforcement`, () => ({ enforced: true })],
  ["name a break-glass Owner", "PUT", () => `/break-glass/${second.id}`, () => ({ on: true })],
  ["set a group mapping", "PUT", () => "/mappings", () => ({ idp_group: "staff", role_key: "member" })],
  ["set the session lifetime", "PUT", () => "/session-lifetime", () => ({ hours: 8 })],
];

describe("the writes of the company sign-in panel", () => {
  it.each(WRITES)("%s: an Admin is refused", async (_title, method, path, body) => {
    await ensureDomain();
    const answer = await send(admin, method, path(), body());
    expect(answer.status).toBe(403);
  });

  it.each(WRITES)(
    "%s: an Owner whose step-up is old is asked for one",
    async (_title, method, path, body) => {
      await ensureDomain();
      await age(owner, "11 minutes");
      const answer = await send(owner, method, path(), body());
      expect([answer.status, await codeOf(answer)]).toEqual([403, "step_up_required"]);
    },
  );
});

describe("checking a domain", () => {
  it("a check that succeeds stores the pepper the record was made with", async () => {
    await ensureDomain();
    await age(owner, "1 minute");
    published = [challengeValue(new SealedSecret(PEPPER), org, "cfg.example.test")];
    const checked = await send(owner, "POST", `/domains/${domainId}/check`, {});
    const [row] = (
      await fx.admin((client) =>
        client.query("SELECT pepper_version FROM app.organization_sso_domains WHERE id = $1", [domainId]),
      )
    ).rows;
    expect([checked.status, row?.pepper_version]).toEqual([200, pepperVersion(new SealedSecret(PEPPER))]);
  });
});

describe("saving the provider", () => {
  it("with a fresh step-up saves, audits, and answers without the secret", async () => {
    await age(owner, "1 minute");
    const saved = await send(owner, "PUT", "/provider", PROVIDER);
    const text = await saved.clone().text();
    const read = await (await send(owner, "GET", "")).text();
    const audit = await fx.admin(
      async (client) =>
        (
          await client.query(
            "SELECT action, metadata::text AS metadata FROM app.audit_logs WHERE action = 'sso.provider_saved'",
          )
        ).rows,
    );
    const stored = await fx.admin(
      async (client) =>
        (
          await client.query(
            `SELECT row_to_json(p)::text AS row FROM app.sso_providers p WHERE organization_id = $1`,
            [org],
          )
        ).rows[0]?.row ?? "",
    );
    expect(saved.status).toBe(200);
    expect(audit).toHaveLength(1);
    expect(
      leaks([text, read, audit[0]?.metadata ?? "", String(stored), fx.logged.join("")].join("\n"), [CANARY]),
    ).toEqual([]);
  });

  it("a non-https issuer, a private address and another port are refused at once", async () => {
    await age(owner, "1 minute");
    const refused = await Promise.all(
      ["http://idp.fixture.example", "https://10.0.0.5", "https://idp.fixture.example:8443"].map((issuer) =>
        send(owner, "PUT", "/provider", { ...PROVIDER, issuer }),
      ),
    );
    expect(refused.map((answer) => answer.status)).toEqual([422, 422, 422]);
  });
});

describe("saving the provider again", () => {
  it("a second save moves the secret generation on, and no answer carries it", async () => {
    await age(owner, "1 minute");
    const generationOf = () =>
      fx.admin(
        async (client) =>
          (
            await client.query("SELECT secret_generation FROM app.sso_providers WHERE organization_id = $1", [
              org,
            ])
          ).rows[0]?.secret_generation ?? -1,
      );
    const before = await generationOf();
    const first = await send(owner, "PUT", "/provider", PROVIDER);
    const second = await send(owner, "PUT", "/provider", PROVIDER);
    const read = await (await send(owner, "GET", "")).text();
    expect([first.status, second.status, await generationOf()]).toEqual([200, 200, before + 2]);
    expect(read).not.toContain("secret_generation");
    const shown = (JSON.parse(read) as { data: { provider: Record<string, unknown> } }).data.provider;
    expect(Object.keys(shown).sort()).toEqual([
      "admin_mapping_enabled",
      "client_id",
      "groups_claim",
      "id",
      "issuer",
    ]);
  });
});

describe("moving the provider to a new issuer", () => {
  const stored = () =>
    fx.admin(
      async (client) =>
        (
          await client.query(
            `SELECT issuer, secret_generation, encode(secret_ciphertext, 'hex') AS ciphertext
               FROM app.sso_providers WHERE organization_id = $1`,
            [org],
          )
        ).rows[0],
    );
  const MOVED = { ...PROVIDER, issuer: "https://idp-moved.fixture.example" };

  it("a save that moves the issuer and sends no client_secret is refused and changes nothing", async () => {
    await age(owner, "1 minute");
    const before = await stored();
    expect(before).toBeDefined();
    const { client_secret: _omitted, ...withoutSecret } = MOVED;
    const answer = await send(owner, "PUT", "/provider", withoutSecret);
    expect([answer.status, await codeOf(answer), await stored()]).toEqual([400, "validation_failed", before]);
  });

  it("a save with a new issuer and a new secret stores the issuer and reseals the secret", async () => {
    await age(owner, "1 minute");
    const before = await stored();
    const answer = await send(owner, "PUT", "/provider", {
      ...MOVED,
      client_secret: "sso-second-secret-value-2",
    });
    const after = await stored();
    expect(answer.status).toBe(200);
    expect(after.issuer).toBe(MOVED.issuer);
    expect(after.ciphertext).not.toBe(before.ciphertext);
    expect(after.secret_generation).toBe(before.secret_generation + 1);
  });
});
