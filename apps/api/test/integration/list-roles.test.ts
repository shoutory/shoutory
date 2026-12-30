import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

interface Row {
  id: string;
  role?: string;
  org_role?: string;
}
const list = async (cookie: string, path: string): Promise<Row[]> => {
  const answer = await fx.request(`${path}?limit=100`, { headers: { cookie } });
  return ((await answer.json()) as { data: Row[] }).data;
};

const ORGANIZATION_KEYS = ["can_add_ai_servers", "id", "name", "org_role", "slug", "type"];

describe("the list routes answer the caller's own role", () => {
  it("organizations carry org_role for the caller's rows only, with the same keys on every row", async () => {
    const caller = await signedUser(fx, "roles-org");
    const other = await signedUser(fx, "roles-org-other");
    const owned = await seedOrganization(fx, caller.id);
    const joined = await seedOrganization(fx, other.id);
    await addOrganizationMember(fx, joined, caller.id, "member");
    const foreign = await seedOrganization(fx, other.id);
    const rows = await list(caller.cookie, "/api/v1/organizations");
    expect(Object.fromEntries(rows.map((row) => [row.id, row.org_role]))).toEqual({
      [owned]: "owner",
      [joined]: "member",
    });
    expect(rows.some((row) => row.id === foreign)).toBe(false);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(ORGANIZATION_KEYS);
  });

  it("workspaces carry role for the caller's rows only: a viewer shows viewer, an implicit organization admin admin", async () => {
    const caller = await signedUser(fx, "roles-ws");
    const owner = await signedUser(fx, "roles-ws-owner");
    const viewerOrg = await seedOrganization(fx, owner.id);
    const viewed = await seedWorkspace(fx, viewerOrg);
    await addWorkspaceMember(fx, viewed, caller.id, "viewer");
    const adminOrg = await seedOrganization(fx, owner.id);
    await addOrganizationMember(fx, adminOrg, caller.id, "admin");
    const administered = await seedWorkspace(fx, adminOrg);
    const foreign = await seedWorkspace(fx, await seedOrganization(fx, owner.id));
    const rows = await list(caller.cookie, "/api/v1/workspaces");
    expect(Object.fromEntries(rows.map((row) => [row.id, row.role]))).toEqual({
      [viewed]: "viewer",
      [administered]: "admin",
    });
    expect(rows.some((row) => row.id === foreign)).toBe(false);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([
        "ai_writing",
        "app_approval_origins",
        "archived_at",
        "avatar",
        "id",
        "name",
        "organization_id",
        "organization_type",
        "permissions",
        "restore_hold_at",
        "role",
        "role_name",
        "slug",
      ]);
    }
  });
});

describe("the list of workspaces says where the writing features are on", () => {
  const override = (scope: "workspace" | "organization", id: string) =>
    fx.admin((client) =>
      client.query(
        `INSERT INTO app.feature_flag_overrides (flag_key, scope, scope_id, "on") VALUES ('ai-writing', $1, $2, true)`,
        [scope, id],
      ),
    );

  it("gives each row its own answer, by a workspace's override and by an organization's", async () => {
    const caller = await signedUser(fx, "writing-rows");
    const first = await seedOrganization(fx, caller.id);
    const on = await seedWorkspace(fx, first);
    const off = await seedWorkspace(fx, first);
    const second = await seedOrganization(fx, caller.id);
    const covered = await seedWorkspace(fx, second);
    await override("workspace", on);
    await override("organization", second);
    const answer = await fx.request("/api/v1/workspaces?limit=100", { headers: { cookie: caller.cookie } });
    const { data } = (await answer.json()) as { data: { id: string; ai_writing: boolean }[] };
    expect(Object.fromEntries(data.map((row) => [row.id, row.ai_writing]))).toEqual({
      [on]: true,
      [off]: false,
      [covered]: true,
    });
  });
});
