import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { withOrganization } from "../../src/context/with-scope.js";
import { approvalDb } from "../support/approval-db.js";
import {
  archive,
  plantClient,
  plantMember,
  plantOrganization,
  plantOrgMember,
  plantUser,
  requestDeletion,
} from "../support/clients-seed.js";

const t = approvalDb();

const reach = (user: string, org: string) =>
  withOrganization(t.pool("app"), user, org, async (tx, scope) => {
    const visible = await tx.query<{ id: string }>("SELECT id FROM app.workspaces ORDER BY id");
    const write = await tx.query<{ v: string | null }>(
      "SELECT current_setting('app.write_workspace_id', true) AS v",
    );
    return {
      ids: scope.workspaces.map((one) => one.workspace_id).sort(),
      roles: Object.fromEntries(scope.workspaces.map((one) => [one.workspace_id, one.role_key])),
      visible: visible.rows.map((row) => row.id).sort(),
      write: write.rows[0]?.v ?? "",
    };
  });

interface Plant {
  org: string;
  clients: [string, string, string];
  users: Record<string, string>;
}

// One team organization of three clients with a user for each way of reaching them.
async function plantAgency(): Promise<Plant> {
  return t.admin(async (admin) => {
    const { org, owner } = await plantOrganization(admin);
    const a = await plantClient(admin, org, "one");
    const b = await plantClient(admin, org, "two");
    const c = await plantClient(admin, org, "three");
    const users: Record<string, string> = { owner };
    const seat = async (name: string, rows: [string, string, ("active" | "suspended")?][]) => {
      const user = await plantUser(admin, name);
      users[name] = user;
      for (const [ws, role, status] of rows) await plantMember(admin, ws, user, role, status);
    };
    await seat("editor-two", [
      [a, "editor"],
      [b, "editor"],
    ]);
    await seat("viewer-two", [
      [a, "viewer"],
      [b, "viewer"],
    ]);
    await seat("mixed", [
      [a, "admin"],
      [b, "viewer"],
    ]);
    await seat("single", [[a, "editor"]]);
    await seat("suspended", [
      [a, "editor"],
      [b, "editor", "suspended"],
    ]);
    await seat("viewer-all", [
      [a, "viewer"],
      [b, "viewer"],
      [c, "viewer"],
    ]);
    for (const [name, role] of [
      ["billing", "billing"],
      ["member", "member"],
    ] as const) {
      users[name] = await plantUser(admin, name);
      await plantOrgMember(admin, org, users[name] as string, role);
    }
    users.stranger = await plantUser(admin, "stranger");
    return { org, clients: [a, b, c], users };
  });
}

const sorted = (...ids: string[]) => [...ids].sort();

describe("the all-clients scope of an organization", () => {
  it("All-clients rows include only reachable workspaces", async () => {
    const p = await plantAgency();
    const [a, b, c] = p.clients;
    const cases: [string, string[]][] = [
      ["owner", sorted(a, b, c)],
      ["editor-two", sorted(a, b)],
      ["viewer-two", sorted(a, b)],
      ["viewer-all", sorted(a, b, c)],
    ];
    for (const [who, expected] of cases) {
      const outcome = await reach(p.users[who] as string, p.org);
      expect(outcome.ok, who).toBe(true);
      if (outcome.ok) {
        expect(outcome.value.ids, who).toEqual(expected);
        expect(outcome.value.visible, who).toEqual(expected);
      }
    }
  });

  it("gives each workspace the role the caller holds there, and the implicit admin to an organization owner", async () => {
    const p = await plantAgency();
    const [a, b, c] = p.clients;
    const mixed = await reach(p.users.mixed as string, p.org);
    const owner = await reach(p.users.owner as string, p.org);
    expect(mixed.ok && mixed.value.roles).toEqual({ [a]: "admin", [b]: "viewer" });
    expect(owner.ok && owner.value.roles).toEqual({ [a]: "admin", [b]: "admin", [c]: "admin" });
  });

  it.each([
    ["a member with one stored membership", "single"],
    ["a member whose second membership is suspended", "suspended"],
    ["an organization member with no workspace", "member"],
    ["a billing member with no workspace", "billing"],
    ["a user with no seat in the organization", "stranger"],
  ])("refuses %s as not found", async (_name, who) => {
    const p = await plantAgency();
    expect(await reach(p.users[who] as string, p.org)).toEqual({ ok: false, denial: "not_found" });
  });
});

describe("the all-clients scope refusals", () => {
  it("refuses an absent organization and an unreachable one with the same denial", async () => {
    const p = await plantAgency();
    const other = await t.admin((admin) => plantOrganization(admin));
    const reached = await reach(p.users["editor-two"] as string, p.org);
    expect(reached.ok).toBe(true);
    const absent = await reach(p.users["editor-two"] as string, randomUUID());
    expect(absent).toEqual({ ok: false, denial: "not_found" });
    expect(await reach(p.users["editor-two"] as string, other.org)).toEqual(absent);
    expect(await reach(other.owner, p.org)).toEqual(absent);
  });

  it("is not found for a personal organization even for its owner with two workspaces", async () => {
    const solo = await t.admin(async (admin) => {
      const made = await plantOrganization(admin, { type: "personal" });
      await plantClient(admin, made.org, "solo-one");
      await plantClient(admin, made.org, "solo-two");
      return made;
    });
    expect(await reach(solo.owner, solo.org)).toEqual({ ok: false, denial: "not_found" });
  });

  it("leaves out archived and deletion-pending workspaces", async () => {
    const p = await plantAgency();
    const [a, b, c] = p.clients;
    await t.admin(async (admin) => {
      await archive(admin, c);
      await requestDeletion(admin, b);
    });
    const owner = await reach(p.users.owner as string, p.org);
    expect(owner.ok && owner.value.ids).toEqual([a]);
    expect(await reach(p.users["viewer-two"] as string, p.org)).toEqual({ ok: false, denial: "not_found" });
  });

  it("opens a read-only transaction: no write workspace is set", async () => {
    const p = await plantAgency();
    const outcome = await reach(p.users["editor-two"] as string, p.org);
    expect(outcome.ok && outcome.value.write).toBe("");
  });
});

describe("the all-clients entry rule", () => {
  it("admits an organization admin who reaches only one workspace", async () => {
    const solo = await t.admin(async (admin) => {
      const { org } = await plantOrganization(admin);
      const ws = await plantClient(admin, org, "only");
      const adminUser = await plantUser(admin, "org-admin");
      await plantOrgMember(admin, org, adminUser, "admin");
      return { org, ws, adminUser };
    });
    const outcome = await reach(solo.adminUser, solo.org);
    expect(outcome.ok && outcome.value.ids).toEqual([solo.ws]);
    expect(outcome.ok && outcome.value.roles).toEqual({ [solo.ws]: "admin" });
  });
});
