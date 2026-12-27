import { createHmac } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { unsubscribeToken } from "../../src/mail/unsubscribe-token.js";
import {
  addMember,
  ask,
  createKey,
  erasePerson,
  type Member,
  ownerSession,
  PASSWORD,
  signIn,
  startApi,
} from "../support/restore-api.js";
import { relayAll, restoreInstanceWorld, type World } from "../support/restore-world.js";

vi.mock("@shoutory/provider-registry", async () =>
  (await import("../support/restore-mocks.js")).fixtureProviders(),
);
vi.mock("../../src/channels/provider-egress.js", () => ({ providerEgress: () => () => fetch }));

const ROW_MS = 150_000;
const OLD = "pepper-before-the-change-0123456789ab";
const NEW = "pepper-after-the-change-0123456789abc";
// What `secrets check` calls a pepper: it can be said aloud, the pepper cannot.
const versionOf = (pepper: string) =>
  createHmac("sha256", pepper).update("version").digest("hex").slice(0, 8);

// After the backup: one person is erased, and another changes their password, whose access entry is written under
// the old pepper.
async function goesOn(world: World, erasedPerson: Member, other: Member): Promise<void> {
  const live = await startApi(world);
  await erasePerson(world, live, erasedPerson);
  const session = await signIn(live, other.email);
  const body = { currentPassword: PASSWORD, newPassword: `${PASSWORD}-next` };
  await ask(live, "/api/auth/change-password", { cookie: session.cookie, body });
  await live.stop();
  await relayAll(world);
}

it(
  "after a pepper change the old key works, the erasure replay matches and an old unsubscribe link stores its row; with the previous pepper removed an unused key is refused and `secrets check` names it",
  async () => {
    const world = await restoreInstanceWorld({ SHOUTORY_HMAC_PEPPER: OLD });
    try {
      const workspace = await world.seed.workspace();
      const person = await addMember(world, workspace, "editor");
      const other = await addMember(world, workspace, "editor");
      await relayAll(world);
      const before = await ownerSession(world, workspace);
      const used = await createKey(world, before.api, before.cookie, workspace);
      const idle = await createKey(world, before.api, before.cookie, workspace);
      const link = unsubscribeToken(new SealedSecret(OLD), "reader@example.test");
      await before.api.stop();
      await world.backup();
      await goesOn(world, person, other);

      world.env({ SHOUTORY_HMAC_PEPPER: NEW, SHOUTORY_HMAC_PEPPER_PREVIOUS: OLD });
      await world.putBack();
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      const api = await startApi(world);
      const reads = async (key: string, at = api) =>
        (await ask(at, `/api/v1/workspaces/${workspace}/posts`, { key })).status;
      const erased =
        (await world.rows('SELECT id FROM auth."user" WHERE id = $1', [person.userId])).length === 0;
      const posted = await ask(api, `/api/v1/unsubscribe/${link}`, { method: "POST" });
      const changed = {
        usedKey: await reads(used.key),
        erasedAgain: erased,
        unsubscribed: posted.status < 300,
        suppressions: (await world.rows("SELECT * FROM app.email_suppressions")).length,
        oldPassword: (await signIn(api, other.email)).status,
      };
      await api.stop();

      world.env({ SHOUTORY_HMAC_PEPPER: NEW, SHOUTORY_HMAC_PEPPER_PREVIOUS: "" });
      const later = await startApi(world);
      const check = await world.command(["secrets", "check"]);
      const removed = {
        usedKey: await reads(used.key, later),
        idleKey: await reads(idle.key, later),
        checkFails: check.exitCode !== 0,
        checkNamesIt: [...check.out, ...check.err].join("\n").includes(versionOf(OLD)),
      };
      expect({ changed, removed }).toEqual({
        changed: { usedKey: 200, erasedAgain: true, unsubscribed: true, suppressions: 1, oldPassword: 401 },
        removed: { usedKey: 200, idleKey: 401, checkFails: true, checkNamesIt: true },
      });
    } finally {
      await world.close();
    }
  },
  ROW_MS,
);

// A value that lives long and names a pepper, each planted as the only one in the database.
const HELD_ALONE = [
  [
    "an erasure request in grace",
    `INSERT INTO app.erasure_requests
       (subject_kind, subject_id, requested_by, subject_hmac, pepper_version, state, created_at)
     VALUES ('workspace', $1, $1, decode(repeat('00', 32), 'hex'), $2, 'grace', now()) RETURNING id`,
    "DELETE FROM app.erasure_requests",
  ],
  [
    "a verified company domain",
    `INSERT INTO app.organization_sso_domains (organization_id, domain, verified_at, pepper_version)
     SELECT organization_id, 'held.example.test', now(), $2 FROM app.workspaces WHERE id = $1 RETURNING id`,
    "DELETE FROM app.organization_sso_domains",
  ],
] as const;

describe("`secrets check` names a pepper no longer loaded", () => {
  let world: World;
  let workspace: string;
  beforeAll(async () => {
    world = await restoreInstanceWorld({ SHOUTORY_HMAC_PEPPER: NEW });
    workspace = await world.seed.workspace();
  }, ROW_MS);
  afterAll(() => world.close());

  it.each(HELD_ALONE)("when only %s holds it", async (_name, plant, remove) => {
    const before = await world.command(["secrets", "check"]);
    await world.rows(plant, [workspace, versionOf(OLD)]);
    const check = await world.command(["secrets", "check"]);
    await world.rows(remove);
    expect([before.exitCode, check.exitCode]).toEqual([0, 1]);
    expect(check.err.join("\n")).toContain(versionOf(OLD));
  });
});
