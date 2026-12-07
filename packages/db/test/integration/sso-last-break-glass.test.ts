import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import {
  giveFactors,
  IP,
  ownerCtx,
  plantDomain,
  plantSsoScene,
  requestId,
  type SsoScene,
} from "../support/sso-seed.js";

const t = approvalDb();

const REMOVE = "SELECT app.organization_member_remove($1, $2, $3, $4)";
const LAST = "SELECT app.sso_last_break_glass($1) AS last";

interface World {
  readonly s: SsoScene;
}

// Two Owners are named break-glass and can sign in with a password and a code; the domain is enforced when asked.
async function world(o: { enforced: boolean; second: boolean }): Promise<World> {
  return t.admin(async (c) => {
    const s = await plantSsoScene(c);
    const names = o.second ? [s.owner, s.owner2] : [s.owner];
    for (const id of names) {
      await giveFactors(c, id, { password: true, totp: true });
      await c.query("UPDATE app.organization_members SET break_glass = true WHERE user_id = $1", [id]);
    }
    await plantDomain(c, s.org, s.domain, { verified: true, enforced: o.enforced });
    return { s };
  });
}

describe("the last break-glass Owner of an enforced domain stays", () => {
  it("is refused removal by another Owner and when leaving, naming the reason", async () => {
    const { s } = await world({ enforced: true, second: false });
    const removed = await t.exec(ownerCtx(s.owner2), REMOVE, [s.org, s.owner, requestId(), IP]);
    const left = await t.exec(ownerCtx(s.owner), REMOVE, [s.org, s.owner, requestId(), IP]);
    expect([removed.error?.code, removed.error?.message]).toEqual([
      "SH409",
      "organization_member_remove: no_break_glass",
    ]);
    expect([left.error?.code, left.error?.message]).toEqual([
      "SH409",
      "organization_member_remove: no_break_glass",
    ]);
  });

  it.each([
    ["another usable break-glass Owner remains", { enforced: true, second: true }],
    ["no domain is enforced", { enforced: false, second: false }],
  ])("may be removed when %s", async (_title, o) => {
    const { s } = await world(o);
    const removed = await t.exec(ownerCtx(s.owner2), REMOVE, [s.org, s.owner, requestId(), IP]);
    expect(removed.error).toBeUndefined();
  });

  it("is reported as the last one to the auth role only while that holds", async () => {
    const only = await world({ enforced: true, second: false });
    const pair = await world({ enforced: true, second: true });
    const open = await world({ enforced: false, second: false });
    const ask = async (w: World, id: string) => (await t.exec(null, LAST, [id], "auth")).rows[0]?.last;
    expect([
      await ask(only, only.s.owner),
      await ask(only, only.s.owner2),
      await ask(pair, pair.s.owner),
      await ask(open, open.s.owner),
    ]).toEqual([true, false, false, false]);
  });
});
