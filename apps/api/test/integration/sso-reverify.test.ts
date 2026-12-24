import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperVersion } from "@shoutory/core/crypto/digest";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { challengeValue } from "../../src/auth/sso/domains.js";
import { reverifyDomains } from "../../src/jobs/sso-reverify.js";
import { createLogger } from "../../src/logging/logger.js";
import { addOrganizationMember, seedOrganization, signedUser } from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

const pepper = new SealedSecret(PEPPER);
let fx: Fixture;
let counter = 0;

beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

interface Planted {
  readonly org: string;
  readonly domain: string;
  readonly owners: string[];
}

// An organization with two Owners and a verified, enforced domain last checked 31 days ago.
async function plant(): Promise<Planted> {
  const tag = `${++counter}-${randomUUID().slice(0, 6)}`;
  const first = await signedUser(fx, `reverify-a-${tag}`);
  const second = await signedUser(fx, `reverify-b-${tag}`);
  const org = await seedOrganization(fx, first.id);
  await addOrganizationMember(fx, org, second.id, "owner");
  const domain = `reverify-${tag}.example.test`;
  await fx.admin((client) =>
    client.query(
      `INSERT INTO app.organization_sso_domains (organization_id, domain, verified_at, last_reverified_at, enforced)
       VALUES ($1, $2, now() - interval '40 days', now() - interval '31 days', true)`,
      [org, domain],
    ),
  );
  const owners = await fx.admin(async (client) =>
    (
      await client.query(
        `SELECT u.email FROM app.organization_members m JOIN auth."user" u ON u.id = m.user_id
            WHERE m.organization_id = $1`,
        [org],
      )
    ).rows.map((row) => row.email as string),
  );
  return { org, domain, owners };
}

const run = (records: (name: string) => Promise<string[]>, previousPeppers?: SealedSecret[]) =>
  reverifyDomains({
    pool: fx.db.pool("worker"),
    logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
    pepper,
    previousPeppers,
    resolveTxt: records,
  });
const storedPepper = async (planted: Planted) =>
  (
    await fx.admin((client) =>
      client.query("SELECT pepper_version FROM app.organization_sso_domains WHERE organization_id = $1", [
        planted.org,
      ]),
    )
  ).rows[0]?.pepper_version as string | null;
const row = (planted: Planted) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT verified_at IS NOT NULL AS verified, enforced,
                  last_reverified_at > now() - interval '1 day' AS fresh
             FROM app.organization_sso_domains WHERE organization_id = $1`,
          [planted.org],
        )
      ).rows[0],
  );
const notices = (planted: Planted) =>
  fx.admin(async (client) =>
    (
      await client.query(
        `SELECT recipient FROM app.email_outbox WHERE template = 'sso_enforcement_dropped' AND recipient = ANY($1)`,
        [planted.owners],
      )
    ).rows.map((r) => r.recipient as string),
  );

describe("the 30 day look at a verified domain", () => {
  it("a domain that still publishes its record is stamped and keeps its enforcement", async () => {
    const planted = await plant();
    const value = challengeValue(pepper, planted.org, planted.domain);
    const result = await run(async () => [value]);
    expect([result.lapsed, await row(planted), await notices(planted)]).toEqual([
      0,
      { verified: true, enforced: true, fresh: true },
      [],
    ]);
  });

  it("a domain that answers without its record loses verification and enforcement, and every Owner is mailed", async () => {
    const planted = await plant();
    const result = await run(async () => ["v=spf1 -all"]);
    expect(result.lapsed).toBeGreaterThanOrEqual(1);
    expect(await row(planted)).toMatchObject({ verified: false, enforced: false });
    expect((await notices(planted)).sort()).toEqual([...planted.owners].sort());
  });

  it("a look stores the pepper the record was made with, an older one too, and a lapse empties it", async () => {
    const older = new SealedSecret("auth-pepper-before-0123456789abcdef");
    const planted = await plant();
    const published = challengeValue(older, planted.org, planted.domain);
    await run(async () => [published], [older]);
    const proven = await storedPepper(planted);
    await fx.admin((client) =>
      client.query(
        "UPDATE app.organization_sso_domains SET last_reverified_at = now() - interval '31 days' WHERE organization_id = $1",
        [planted.org],
      ),
    );
    await run(async () => ["v=spf1 -all"], [older]);
    expect([proven, await storedPepper(planted)]).toEqual([pepperVersion(older), null]);
  });

  it.each([
    ["an answer over the resolver's cap", new EgressError({ class: "size_exceeded", host: "x" })],
    ["a resolver that did not answer", new EgressError({ class: "timeout", host: "x" })],
    ["a resolver that failed (SERVFAIL)", new EgressError({ class: "dns", host: "x" })],
  ])("%s changes nothing", async (_title, failure) => {
    const planted = await plant();
    await run(async () => {
      throw failure;
    });
    expect([await row(planted), await notices(planted)]).toEqual([
      { verified: true, enforced: true, fresh: false },
      [],
    ]);
  });
});
