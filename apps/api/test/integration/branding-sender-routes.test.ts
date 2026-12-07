import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addOrganizationMember, seedOrganization, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };

// The records the check can see: a name that is absent answers none, and a broken name fails the lookup.
const dns = new Map<string, string[]>();
const broken = new Set<string>();
const resolveTxt = async (name: string): Promise<string[]> => {
  if (broken.has(name)) throw new EgressError({ class: "dns", host: name });
  return dns.get(name) ?? [];
};
// The instance's sender settings; a test may take the selector away, and every test starts with it back.
const mail: { from: string; dkimSelector: string | undefined } = {
  from: "Shoutory <noreply@mail.example.test>",
  dkimSelector: "s1",
};

const DOMAIN = "acme.example.test";
const ADDRESS = `hello@${DOMAIN}`;
const SPF = ["v=spf1 include:_spf.relay.example.test ~all"];
const DKIM = ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"];

interface CheckResult {
  status: string;
  records: { kind: string; state: string }[];
}
const stateOf = (result: CheckResult, kind: string) => result.records.find((r) => r.kind === kind)?.state;

let fx: Fixture;
let org: string;
let otherOrg: string;
const who: Record<"owner" | "admin" | "member" | "editor" | "stranger" | "otherOwner", User> = {} as never;

beforeAll(async () => {
  fx = await startFixture({ ssoResolveTxt: resolveTxt, mail });
  who.owner = await signedUser(fx, "sender-owner");
  org = await seedOrganization(fx, who.owner.id);
  who.admin = await signedUser(fx, "sender-admin");
  await addOrganizationMember(fx, org, who.admin.id, "admin");
  who.member = await signedUser(fx, "sender-member");
  await addOrganizationMember(fx, org, who.member.id, "member");
  who.editor = await signedUser(fx, "sender-editor");
  who.stranger = await signedUser(fx, "sender-stranger");
  who.otherOwner = await signedUser(fx, "sender-other");
  otherOrg = await seedOrganization(fx, who.otherOwner.id);
});
afterAll(() => fx.close());
beforeEach(async () => {
  dns.clear();
  broken.clear();
  mail.dkimSelector = "s1";
  await fx.admin(async (client) => {
    await client.query("DELETE FROM app.rate_buckets WHERE scope = 'branding_check'");
    await client.query("DELETE FROM app.organization_branding");
  });
});

const GOOD = {
  light: { primary: "#0b5fd1", on_primary: "#ffffff" },
  dark: { primary: "#8ab4ff", on_primary: "#101010" },
};
const body = (address: string | null = ADDRESS) => ({
  product_name: "Acme Social",
  colours: GOOD,
  logo: null,
  sender: address === null ? null : { address, name: "Acme Social" },
});
const path = (organization = org) => `/api/v1/organizations/${organization}/branding`;
const call = (user: User, method: string, to: string, payload?: unknown) =>
  fx.request(to, {
    method,
    headers: { cookie: user.cookie },
    ...(payload === undefined ? {} : { body: payload }),
  });
const dataOf = async (answer: Response) =>
  ((await answer.clone().json()) as { data: Record<string, unknown> }).data;
const resultOf = async (answer: Response) => (await dataOf(answer)) as unknown as CheckResult;
const check = (user: User = who.owner, organization = org) =>
  call(user, "POST", `${path(organization)}/sender/check`, {});
const sender = async (user: User = who.owner, organization = org) =>
  (await dataOf(await call(user, "GET", path(organization)))).sender as {
    verified_at: string | null;
    challenge: { name: string; value: string };
  };

// Saves the sender of an organization and publishes the records its domain should carry.
async function setUp(
  user: User,
  organization: string,
  have: { ownership?: boolean; spf?: boolean; dkim?: boolean },
): Promise<string> {
  await call(user, "PUT", path(organization), body());
  const { challenge } = await sender(user, organization);
  if (have.ownership) dns.set(challenge.name, [challenge.value]);
  if (have.spf) dns.set(DOMAIN, SPF);
  if (have.dkim) dns.set(`s1._domainkey.${DOMAIN}`, DKIM);
  return challenge.value;
}
const ALL = { ownership: true, spf: true, dkim: true };

describe("checking a sender", () => {
  it("is verified only when the ownership record, SPF and DKIM are all published", async () => {
    await setUp(who.owner, org, ALL);
    const answer = await check();
    const result = await resultOf(answer);
    expect([answer.status, result.status]).toEqual([200, "verified"]);
    expect(result.records.map((r) => [r.kind, r.state])).toEqual([
      ["ownership", "present"],
      ["SPF", "present"],
      ["DKIM", "present"],
    ]);
    expect((await sender()).verified_at).not.toBeNull();
  });

  it.each([
    ["the ownership record", { spf: true, dkim: true }, "ownership"],
    ["SPF", { ownership: true, dkim: true }, "SPF"],
    ["DKIM", { ownership: true, spf: true }, "DKIM"],
  ])("is not verified without %s, and names what is missing", async (_what, have, kind) => {
    await setUp(who.owner, org, have);
    const result = await resultOf(await check());
    expect([result.status, stateOf(result, kind)]).toEqual(["not_verified", "missing"]);
    expect((await sender()).verified_at).toBeNull();
  });

  it("is not verified when the instance has no DKIM selector to look for", async () => {
    mail.dkimSelector = undefined;
    await setUp(who.owner, org, ALL);
    const result = await resultOf(await check());
    expect([result.status, stateOf(result, "DKIM")]).toEqual(["not_verified", "not_checked"]);
  });

  it("never lets organization A's record verify organization B on the same domain", async () => {
    const valueOfA = await setUp(who.owner, org, { spf: true, dkim: true });
    const valueOfB = await setUp(who.otherOwner, otherOrg, {});
    expect(valueOfB).not.toBe(valueOfA);
    dns.set(`_shoutory-sender.${DOMAIN}`, [valueOfA]);
    expect((await resultOf(await check(who.otherOwner, otherOrg))).status).toBe("not_verified");
    expect((await resultOf(await check())).status).toBe("verified");
    dns.set(`_shoutory-sender.${DOMAIN}`, [valueOfA, valueOfB]);
    expect((await resultOf(await check(who.otherOwner, otherOrg))).status).toBe("verified");
  });
});

describe("when a check cannot settle", () => {
  it("a lookup that fails is unknown and changes nothing", async () => {
    await setUp(who.owner, org, ALL);
    await check();
    broken.add(`_shoutory-sender.${DOMAIN}`);
    expect((await resultOf(await check())).status).toBe("unknown");
    expect((await sender()).verified_at).not.toBeNull();
  });

  it("a record that disappears clears a verified sender at the next check", async () => {
    await setUp(who.owner, org, ALL);
    await check();
    dns.delete(DOMAIN);
    expect((await resultOf(await check())).status).toBe("not_verified");
    expect((await sender()).verified_at).toBeNull();
  });

  it("is refused for an organization with no sender address", async () => {
    await call(who.owner, "PUT", path(), body(null));
    expect((await check()).status).toBe(400);
  });

  it("is throttled: ten checks fill the window, the save counts as one, and the next waits", async () => {
    await setUp(who.owner, org, {});
    const answers: Response[] = [];
    for (let n = 0; n < 12; n++) answers.push(await check());
    const statuses = answers.map((a) => a.status);
    expect([statuses.filter((s) => s === 200).length, statuses.at(-1)]).toEqual([9, 429]);
    expect(answers.at(-1)?.headers.get("retry-after")).toMatch(/^\d+$/);
  });

  it("writes one audit row for the check that names no address", async () => {
    await setUp(who.owner, org, ALL);
    const audited = () =>
      fx.admin(
        async (client) =>
          (
            await client.query(
              `SELECT organization_id, metadata::text AS metadata FROM app.audit_logs
                 WHERE action = 'branding.sender_checked' AND organization_id = $1 ORDER BY at, id`,
              [org],
            )
          ).rows,
      );
    const before = (await audited()).length;
    dns.delete(DOMAIN);
    await check();
    dns.set(DOMAIN, SPF);
    await check();
    const rows = await audited();
    expect(rows.slice(before)).toEqual([
      { organization_id: org, metadata: '{"verified": false}' },
      { organization_id: org, metadata: '{"verified": true}' },
    ]);
  });
});

describe("who may check a sender", () => {
  it.each([
    ["an organization Owner", 200, () => who.owner],
    ["an organization Admin", 200, () => who.admin],
    ["an organization member", 403, () => who.member],
    ["a person with no organization", 404, () => who.editor],
    ["a stranger", 404, () => who.stranger],
    ["the Owner of another organization", 404, () => who.otherOwner],
  ])("%s: the check answers %i", async (_who, status, user) => {
    await call(who.owner, "PUT", path(), body());
    expect((await check(user())).status).toBe(status);
  });

  it("a caller with no session is refused", async () => {
    expect((await fx.request(`${path()}/sender/check`, { method: "POST", body: {} })).status).toBe(401);
  });
});

describe("saving a sender", () => {
  it("checks it as it is saved, so published records verify it at once", async () => {
    await setUp(who.owner, org, ALL);
    await call(who.owner, "PUT", path(), body());
    expect((await sender()).verified_at).not.toBeNull();
  });

  it("a save with the check window full is saved and answers that the sender is unknown", async () => {
    await setUp(who.owner, org, ALL);
    for (let n = 0; n < 9; n++) await check();
    const saved = await call(who.owner, "PUT", path(), body());
    expect([saved.status, await dataOf(saved)]).toEqual([200, { saved: true, sender: "unknown" }]);
  });

  it("an address that changes is no longer verified until the new domain checks out", async () => {
    await setUp(who.owner, org, ALL);
    await check();
    const saved = await call(who.owner, "PUT", path(), body("hello@other.example.test"));
    expect(saved.status).toBe(200);
    expect((await sender()).verified_at).toBeNull();
  });
});
