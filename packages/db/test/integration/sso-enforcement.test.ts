import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import {
  giveFactors,
  IP,
  ownerCtx,
  plantDomain,
  plantProvider,
  plantSsoScene,
  requestId,
  type SsoScene,
} from "../support/sso-seed.js";

const t = approvalDb();

const ENFORCE = "SELECT app.sso_enforcement_set($1, $2, $3, $4, $5)";
const GLASS = "SELECT app.sso_break_glass_set($1, $2, $3, $4, $5)";
const ENFORCED = "SELECT app.sso_enforced($1) AS refused";
const DISCOVER = "SELECT app.sso_discover($1) AS offered";

interface World {
  s: SsoScene;
  domainId: string;
}

async function world(o: { verified?: boolean; enforced?: boolean } = {}): Promise<World> {
  return t.admin(async (client) => {
    const s = await plantSsoScene(client);
    await plantProvider(client, s.org);
    return { s, domainId: await plantDomain(client, s.org, s.domain, o) };
  });
}

const glass = (w: World, who: string, on = true, by = w.s.owner) =>
  t.exec(ownerCtx(by), GLASS, [w.s.org, who, on, requestId(), IP]);
const enforce = (w: World, on = true, by = w.s.owner) =>
  t.exec(ownerCtx(by), ENFORCE, [w.s.org, w.domainId, on, requestId(), IP]);
const refused = async (email: string) => (await t.exec(null, ENFORCED, [email], "auth")).rows[0]?.refused;
const glassFlags = async (w: World) =>
  (
    await t.rows(
      "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND break_glass ORDER BY user_id",
      [w.s.org],
    )
  ).map((row) => row.user_id as string);

describe("break-glass Owners", () => {
  it("only an Owner of the organization is named, and the flag lands on that member", async () => {
    const w = await world();
    const named = await glass(w, w.s.owner2);
    expect(named.error).toBeUndefined();
    expect(await glassFlags(w)).toEqual([w.s.owner2]);
  });

  it.each([
    ["an Admin", (w: World) => w.s.admin],
    ["a plain member", (w: World) => w.s.member],
    ["a person who is not in the organization", (w: World) => w.s.stranger.id],
  ])("%s cannot be named", async (_title, who) => {
    const w = await world();
    const named = await glass(w, who(w));
    expect(named.error?.code).toBe("22023");
  });

  it("at most two are named", async () => {
    const w = await world();
    const first = await glass(w, w.s.owner);
    const second = await glass(w, w.s.owner2);
    const third = await glass(w, w.s.owner3);
    expect([first.error, second.error]).toEqual([undefined, undefined]);
    expect([third.error?.code, third.error?.message]).toEqual([
      "SH409",
      "sso_break_glass_set: break_glass_limit",
    ]);
  });

  it("naming one is for an Owner only, and an Admin who tries is refused as too low", async () => {
    const w = await world();
    const named = await glass(w, w.s.owner2, true, w.s.admin);
    expect(named.error?.code).toBe("SH403");
  });
});

describe("requiring company sign-in", () => {
  it.each([
    ["no break-glass Owner", async () => undefined],
    [
      "a break-glass Owner with a password only",
      async (w: World) => {
        await t.admin((c) => giveFactors(c, w.s.owner, { password: true, totp: false }));
        await glass(w, w.s.owner);
      },
    ],
    [
      "a break-glass Owner with a second factor only",
      async (w: World) => {
        await t.admin((c) => giveFactors(c, w.s.owner, { password: false, totp: true }));
        await glass(w, w.s.owner);
      },
    ],
  ])("is refused with %s", async (_title, prepare) => {
    const w = await world();
    await prepare(w);
    const answer = await enforce(w);
    expect([answer.error?.code, answer.error?.message]).toEqual([
      "SH409",
      "sso_enforcement_set: no_break_glass",
    ]);
  });

  it("is allowed with a break-glass Owner who has a password and a second factor", async () => {
    const w = await world();
    await t.admin((c) => giveFactors(c, w.s.owner, { password: true, totp: true }));
    await glass(w, w.s.owner);
    const answer = await enforce(w);
    const row = await t.rows("SELECT enforced FROM app.organization_sso_domains WHERE id = $1", [w.domainId]);
    expect([answer.error, row]).toEqual([undefined, [{ enforced: true }]]);
  });
});

describe("requiring company sign-in: its limits", () => {
  it("is refused for a domain that is not verified", async () => {
    const w = await world({ verified: false });
    await t.admin((c) => giveFactors(c, w.s.owner, { password: true, totp: true }));
    await glass(w, w.s.owner);
    const answer = await enforce(w);
    expect(answer.error?.code).toBe("SH409");
  });

  it("is refused while the organization has no saved provider, however ready its Owners are", async () => {
    const w = await t.admin(async (client) => {
      const s = await plantSsoScene(client);
      return { s, domainId: await plantDomain(client, s.org, s.domain) };
    });
    await t.admin((c) => giveFactors(c, w.s.owner, { password: true, totp: true }));
    await glass(w, w.s.owner);
    const answer = await enforce(w);
    expect([answer.error?.code, answer.error?.message]).toEqual([
      "SH409",
      "sso_enforcement_set: no_provider",
    ]);
  });

  it("cannot lose its last qualifying break-glass Owner while it is on", async () => {
    const w = await world();
    await t.admin((c) => giveFactors(c, w.s.owner, { password: true, totp: true }));
    await glass(w, w.s.owner);
    await enforce(w);
    const removed = await glass(w, w.s.owner, false);
    expect([removed.error?.code, removed.error?.message]).toEqual([
      "SH409",
      "sso_break_glass_set: no_break_glass",
    ]);
  });

  it("can always be turned off", async () => {
    const w = await world({ enforced: true });
    const off = await enforce(w, false);
    expect(off.error).toBeUndefined();
    expect(await refused(`anyone@${w.s.domain}`)).toBe(false);
  });
});

describe("the enforcement check every sign-in path asks", () => {
  it("refuses an address on an enforced, verified domain, whether or not the person exists", async () => {
    const w = await world({ enforced: true });
    expect([
      await refused(`someone@${w.s.domain}`),
      await refused(`SOMEONE@${w.s.domain.toUpperCase()}`),
    ]).toEqual([true, true]);
  });

  it.each([
    ["a domain nobody verified", async (w: World) => ({ email: "a@nowhere.example.test", w })],
    ["a verified domain that is not enforced", async (w: World) => ({ email: `a@loose.${w.s.domain}` })],
  ])("lets an address on %s through", async (_title, prepare) => {
    const w = await world({ enforced: true });
    await t.admin((c) => plantDomain(c, w.s.org, `loose.${w.s.domain}`, { verified: true, enforced: false }));
    const { email } = await prepare(w);
    expect(await refused(email)).toBe(false);
  });

  it("does not enforce a domain whose verification has lapsed", async () => {
    const w = await world({ verified: false, enforced: true });
    expect(await refused(`a@${w.s.domain}`)).toBe(false);
  });

  it("lets a break-glass Owner through, and only that Owner", async () => {
    const w = await world({ enforced: true });
    await t.admin(async (c) => {
      await c.query('UPDATE auth."user" SET email = $2 WHERE id = $1', [w.s.owner, `glass@${w.s.domain}`]);
      await c.query('UPDATE auth."user" SET email = $2 WHERE id = $1', [
        w.s.owner2,
        `plain-owner@${w.s.domain}`,
      ]);
      await c.query("UPDATE app.organization_members SET break_glass = true WHERE user_id = $1", [w.s.owner]);
    });
    expect([await refused(`glass@${w.s.domain}`), await refused(`plain-owner@${w.s.domain}`)]).toEqual([
      false,
      true,
    ]);
  });
});

describe("offering the company sign-in button", () => {
  it("answers by the domain alone: a verified domain with a provider offers it", async () => {
    const w = await world({ enforced: false });
    const known = await t.exec(null, DISCOVER, [w.s.domain], "auth");
    const unknown = await t.exec(null, DISCOVER, ["unrelated.example.test"], "auth");
    expect([known.rows[0]?.offered, unknown.rows[0]?.offered]).toEqual([true, false]);
  });

  it("does not offer a domain that is not verified", async () => {
    const w = await world({ verified: false });
    const answer = await t.exec(null, DISCOVER, [w.s.domain], "auth");
    expect(answer.rows[0]?.offered).toBe(false);
  });
});
