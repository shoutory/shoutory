import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registeredRoutes } from "../../src/http/define-route.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
beforeAll(async () => {
  // The AI routes are registered only where AI has its road out; nothing here takes it.
  const egress = () => Promise.reject(new Error("a route list asks nothing"));
  const operator = createOperatorPolicy({ allowCidrs: [] });
  fx = await startFixture({ ai: { egress, operator, localServers: [] } });
});
afterAll(() => fx.close());

const WS = "/api/v1/workspaces/:workspace_id";
const code = (permission: string) => ({ workspace: "workspace_id", permission });

// Each route declares the code its definer checks, so a custom role is admitted or refused by both alike.
const WANTED: [
  string,
  string,
  ReturnType<typeof code> | (ReturnType<typeof code> & { split: true }) | "user",
][] = [
  ["PATCH", `${WS}/members/:user_id`, code("settings.manage")],
  ["DELETE", `${WS}/members/:user_id`, code("settings.manage")],
  ["PUT", `${WS}/members/:user_id/needs-approval`, code("settings.manage")],
  ["POST", `${WS}/members/me/leave`, "user"],
  ["POST", `${WS}/invitations`, code("settings.manage")],
  ["DELETE", `${WS}/invitations/:invitation_id`, code("settings.manage")],
  ["POST", "/api/v1/invitations/accept", "user"],
  // Split, so the read scope passes an archived workspace: restoring one is the point of the route.
  ["POST", `${WS}/archive`, { ...code("settings.manage"), split: true }],
  ["POST", `${WS}/unarchive`, { ...code("settings.manage"), split: true }],
  ["POST", `${WS}/ai/writing/estimate`, { ...code("posts.edit"), split: true }],
  ["POST", `${WS}/ai/writing/run`, { ...code("posts.edit"), split: true }],
  ["POST", `${WS}/ai/writing/:generation_id/accept`, code("posts.edit")],
];

describe("route access declarations", () => {
  it.each(WANTED)("%s %s", (method, path, access) => {
    const found = registeredRoutes(fx.app).find((route) => route.method === method && route.path === path);
    expect(found?.access, `${method} ${path}`).toEqual(access);
  });

  it.each([
    ["the portal contact and grant routes", `${WS}/portal/`, "portal.manage"],
    ["the share link routes", `${WS}/share-links`, "share.manage"],
  ])("%s declare %s", (_title, prefix, permission) => {
    const routes = registeredRoutes(fx.app).filter((route) => route.path.startsWith(prefix));
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      const named = `${route.method} ${route.path}`;
      // Turning hand-copied links on or off is an Owner's alone.
      const own = named === `PUT ${WS}/portal/handed-links` ? "workspace.danger" : permission;
      expect(route.access, named).toEqual(code(own));
    }
  });
});

const ORG = "/api/v1/organizations/:organization_id";
const STEP_UP: [string, string, string, Record<string, unknown> | undefined][] = [
  ["POST", `${WS}/roles`, "role create", { name: "Step up", permissions: ["posts.view"] }],
  ["PATCH", `${WS}/roles/:role_id`, "role update", { name: "Step up", permissions: ["posts.view"] }],
  ["DELETE", `${WS}/roles/:role_id`, "role archive", undefined],
  ["DELETE", `${ORG}/members/:user_id`, "organization member removal", undefined],
  [
    "POST",
    `${ORG}/invitations`,
    "organization invitation",
    { email: "step-up@example.test", org_role: "member" },
  ],
];

describe("the step-up table", () => {
  it.each(STEP_UP)("%s %s (%s) is a step-up route", (method, path) => {
    const found = registeredRoutes(fx.app).find((route) => route.method === method && route.path === path);
    expect(found?.policy, `${method} ${path}`).toBe("step_up");
  });

  it("the role list is a session route that needs settings.manage", () => {
    const found = registeredRoutes(fx.app).find(
      (route) => route.method === "GET" && route.path === `${WS}/roles`,
    );
    expect([found?.policy, found?.access]).toEqual(["session", code("settings.manage")]);
  });

  it.each(STEP_UP)(
    "%s %s (%s) answers 403 step_up_required once the step-up is stale",
    async (method, path, _name, body) => {
      const owner = await signedUser(fx, "step-up-owner");
      const organization = await seedOrganization(fx, owner.id);
      const workspace = await seedWorkspace(fx, organization);
      await addWorkspaceMember(fx, workspace, owner.id, "owner");
      await fx.admin((client) =>
        client.query(
          "UPDATE app.session_step_ups SET at = clock_timestamp() - interval '11 minutes' WHERE user_id = $1",
          [owner.id],
        ),
      );
      const url = path
        .replace(":workspace_id", workspace)
        .replace(":organization_id", organization)
        .replace(":role_id", crypto.randomUUID())
        .replace(":user_id", crypto.randomUUID());
      const answer = await fx.request(url, {
        method,
        headers: { cookie: owner.cookie },
        ...(body ? { body } : {}),
      });
      const { error } = (await answer.json()) as { error: { code: string } };
      expect([answer.status, error.code]).toEqual([403, "step_up_required"]);
    },
  );
});

// A role's rank is the highest tier among its codes, so the definers that ask for a rank admit a role that holds
// settings.manage alone; the route's own code is what keeps such a role out of the posts routes.
describe("the route's code is the barrier: settings.manage alone does not reach the posts routes", () => {
  async function restoreStatus(codes: string[]): Promise<number> {
    const founder = await signedUser(fx, "barrier-founder");
    const workspace = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
    await addWorkspaceMember(fx, workspace, founder.id, "owner");
    const holder = await signedUser(fx, "barrier-holder");
    const key = `custom_${crypto.randomUUID().replaceAll("-", "").slice(-25)}`;
    await fx.admin(async (client) => {
      const role = await client.query(
        "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, $2, $3, $4) RETURNING id",
        [workspace, key, `barrier ${key.slice(-6)}`, codes],
      );
      await client.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
        [workspace, holder.id, role.rows[0].id],
      );
    });
    const answer = await fx.request(
      `/api/v1/workspaces/${workspace}/posts/${crypto.randomUUID()}/versions/${crypto.randomUUID()}/restore`,
      { method: "POST", headers: { cookie: holder.cookie } },
    );
    return answer.status;
  }

  it("answers 403 to a role holding settings.manage alone and not 403 to one holding posts.edit", async () => {
    expect(await restoreStatus(["posts.view", "settings.manage"])).toBe(403);
    expect(await restoreStatus(["posts.view", "posts.edit"])).not.toBe(403);
  });
});
