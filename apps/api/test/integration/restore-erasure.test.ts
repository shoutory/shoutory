import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import {
  addMember,
  ask,
  erasePerson,
  type Member,
  ownerOf,
  signIn,
  startApi,
} from "../support/restore-api.js";
import { type Running, relayAll, restoreInstanceWorld, type World } from "../support/restore-world.js";

vi.mock("@shoutory/provider-registry", async () =>
  (await import("../support/restore-mocks.js")).fixtureProviders(),
);
vi.mock("../../src/channels/provider-egress.js", () => ({ providerEgress: () => () => fetch }));

const ROW_MS = 120_000;

/** A workspace and its organization with no Owner left, and a member of both. */
async function ownerless(world: World) {
  const workspace = await world.seed.workspace();
  const member = await addMember(world, workspace, "admin");
  const found = await world.rows("SELECT organization_id AS id FROM app.workspaces WHERE id = $1", [
    workspace,
  ]);
  const organization = String(found[0]?.id);
  const email = String(
    (await world.rows('SELECT email FROM auth."user" WHERE id = $1', [member.userId]))[0]?.email,
  );
  // As a replayed erasure leaves it: no rule of the product lets the last Owner be removed by hand.
  await world.admin(async (client) => {
    await client.query("SET session_replication_role = replica");
    await client.query(
      `DELETE FROM app.workspace_members m USING app.roles r
       WHERE m.role_id = r.id AND r.key = 'owner' AND m.workspace_id = $1`,
      [workspace],
    );
    await client.query(
      "DELETE FROM app.organization_members WHERE org_role = 'owner' AND organization_id = $1",
      [organization],
    );
  });
  return { workspace, organization, email, userId: member.userId };
}

it(
  "the server's console names an Owner where there is none, a member only, once, with an audit row",
  async () => {
    const world = await restoreInstanceWorld();
    try {
      const at = await ownerless(world);
      for (const [kind, id] of [
        ["workspace", at.workspace],
        ["organization", at.organization],
      ] as const) {
        const name = (email: string) => world.command([kind, "set-owner", id, "--email", email]);
        expect((await name("stranger@example.test")).exitCode).toBe(1);
        const named = await name(at.email);
        expect(named.exitCode, named.err.join("\n")).toBe(0);
        const again = await name(at.email);
        expect([again.exitCode, again.err.join("\n")]).toEqual([1, expect.stringMatching(/has an Owner/)]);
        const audit = `SELECT count(*)::int AS n FROM app.audit_logs WHERE action = $1 AND resource_id = $2`;
        expect(await world.rows(audit, [`${kind}.owner_set`, at.userId])).toEqual([{ n: 1 }]);
      }
    } finally {
      await world.close();
    }
  },
  ROW_MS,
);

const printed = (restored: { out: string[]; err: string[] }) => [...restored.out, ...restored.err].join("\n");

const ownerIdOf = async (world: World, workspace: string) =>
  (
    await world.rows(
      `SELECT m.user_id AS id FROM app.workspace_members m JOIN app.roles r ON r.id = m.role_id
       WHERE m.workspace_id = $1 AND r.key = 'owner'`,
      [workspace],
    )
  ).map((row) => row.id);

async function handOver(world: World, api: Running, owner: Member, workspace: string, to: string) {
  await world.rows("DELETE FROM app.rate_buckets");
  const { cookie } = await signIn(api, owner.email);
  const path = `/api/v1/workspaces/${workspace}/members/${to}`;
  const answer = await ask(api, path, { cookie, method: "PATCH", body: { role_key: "owner" } });
  if (answer.status >= 400) throw new Error(`handover: ${answer.status} ${JSON.stringify(answer.body)}`);
}

it(
  "an Owner who handed the workspace over after the backup and was then erased leaves it with its new Owner, not named",
  async () => {
    const world = await restoreInstanceWorld();
    try {
      const workspace = await world.seed.workspace();
      const owner = await ownerOf(world, workspace);
      const next = await addMember(world, workspace, "admin");
      // The organization has a second Owner, so the first may be erased.
      await world.rows("UPDATE app.organization_members SET org_role = 'owner' WHERE user_id = $1", [
        next.userId,
      ]);
      await relayAll(world);
      await world.backup();
      const live = await startApi(world);
      await handOver(world, live, owner, workspace, next.userId);
      await relayAll(world);
      await erasePerson(world, live, owner);
      await live.stop();
      await world.putBack();
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      expect(await ownerIdOf(world, workspace)).toEqual([next.userId]);
      expect(printed(restored)).not.toContain(`workspace ${workspace} has no Owner`);
    } finally {
      await world.close();
    }
  },
  ROW_MS,
);

it(
  "a workspace with no Owner is named also when nothing was erased",
  async () => {
    const world = await restoreInstanceWorld();
    try {
      const at = await ownerless(world);
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      expect(printed(restored)).toContain(`workspace ${at.workspace} has no Owner`);
      expect(printed(restored)).toContain(`organization ${at.organization} has no Owner`);
    } finally {
      await world.close();
    }
  },
  ROW_MS,
);

it(
  "a handover to a person who was not yet a member names the command that sets the Owner",
  async () => {
    const world = await restoreInstanceWorld();
    try {
      const workspace = await world.seed.workspace();
      const owner = await ownerOf(world, workspace);
      // The copy holds the account, and not yet as a member of this workspace.
      const next = await addMember(world, workspace, "admin");
      await world.rows("DELETE FROM app.workspace_members WHERE user_id = $1", [next.userId]);
      await world.backup();
      await world.rows(
        `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
         SELECT $1, $2, r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = 'admin'`,
        [workspace, next.userId],
      );
      const live = await startApi(world);
      await handOver(world, live, owner, workspace, next.userId);
      await live.stop();
      await relayAll(world);
      await world.putBack();
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      expect(printed(restored)).toContain(`shoutory workspace set-owner ${workspace} --email`);
    } finally {
      await world.close();
    }
  },
  ROW_MS,
);

it(
  "a handover after the backup to an account the copy does not hold names the workspace, and other acts do not",
  async () => {
    const world = await restoreInstanceWorld();
    try {
      const workspace = await world.seed.workspace();
      const owner = await ownerOf(world, workspace);
      await relayAll(world);
      await world.backup();
      const next = await addMember(world, workspace, "admin");
      const other = await addMember(world, workspace, "editor");
      const live = await startApi(world);
      await handOver(world, live, owner, workspace, next.userId);
      const path = `/api/v1/workspaces/${workspace}/members/${other.userId}`;
      const { cookie } = await signIn(live, next.email);
      const demoted = await ask(live, path, { cookie, method: "PATCH", body: { role_key: "viewer" } });
      expect(demoted.status).toBeLessThan(400);
      await live.stop();
      await relayAll(world);
      await world.putBack();
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      expect(restored.err.filter((line) => line.includes(workspace))).toEqual([
        `workspace ${workspace} was handed to another Owner after the backup, to an account this copy does not ` +
          "hold, so its Owner here is the one from the backup",
      ]);
      expect(await ownerIdOf(world, workspace)).toEqual([owner.userId]);
    } finally {
      await world.close();
    }
  },
  ROW_MS,
);

const accountRows = (world: World, userId: string) =>
  world.rows('SELECT id FROM auth."user" WHERE id = $1', [userId]);

it(
  "a person erased after the backup stays erased when the database and the media volume are both restored",
  async () => {
    const world = await restoreInstanceWorld();
    const mediaCopy = join(world.dirs.media, "..", "media-backup");
    try {
      const workspace = await world.seed.workspace();
      const person = await addMember(world, workspace, "editor");
      const avatar = `users/${person.userId}/avatar.webp`;
      const media = createFsDriver(world.dirs.media);
      await media.put(avatar, new Blob(["webp"]).stream(), 100);
      await relayAll(world);
      await world.backup();
      await cp(world.dirs.media, mediaCopy, { recursive: true });

      const live = await startApi(world);
      await erasePerson(world, live, person);
      await live.stop();
      expect(await accountRows(world, person.userId)).toEqual([]);

      // Both go back to the backup; the ledger has a volume of its own and goes on.
      await world.putBack();
      await rm(world.dirs.media, { recursive: true, force: true });
      await cp(mediaCopy, world.dirs.media, { recursive: true });
      expect(await accountRows(world, person.userId)).toHaveLength(1);
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      expect(await accountRows(world, person.userId)).toEqual([]);
      expect((await media.list(`users/${person.userId}/`)).keys).toEqual([]);
    } finally {
      await world.close();
    }
  },
  ROW_MS,
);
