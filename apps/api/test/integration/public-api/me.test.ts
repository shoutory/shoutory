import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  API,
  bearer,
  issue,
  MCP,
  type OAuthWorld,
  raw,
  SAME_ORIGIN,
  seedClient,
  startOAuthWorld,
  type User,
} from "../../support/oauth-world.js";
import { mintKey } from "../../support/public-posts-world.js";
import { addWorkspaceMember, seedWorkspace, signedUser } from "../../support/tenancy.js";

let w: OAuthWorld;
let clientId: string;

beforeAll(async () => {
  w = await startOAuthWorld();
  clientId = await seedClient(w);
  const name = (id: string, value: string) =>
    w.fx.admin((a) => a.query("UPDATE app.workspaces SET name = $2 WHERE id = $1", [id, value]));
  await name(w.wsA, "Workspace A");
  await name(w.wsB, "Workspace B");
}, 120_000);
afterAll(() => w?.fx.close());

const me = (token: string) => raw(w, "/api/v1/me", { headers: bearer(token) });
const dataOf = async (answer: Response) => ((await answer.json()) as { data: unknown }).data;

// A person of their own for each grant, so that ending one person's grants touches no other row of the file.
async function member(label: string, workspaces: string[]): Promise<User> {
  const user = await signedUser(w.fx, label);
  for (const ws of workspaces) await addWorkspaceMember(w.fx, ws, user.id, "editor");
  return user;
}

const personName = (id: string) =>
  w.fx.admin(
    async (a) => (await a.query("SELECT name FROM auth.user WHERE id = $1", [id])).rows[0]?.name as string,
  );

const tokenFor = (who: User, workspaces: string[], resource = API) =>
  issue(w, who, {
    clientId,
    workspaceIds: workspaces,
    scope: "posts:read posts:create offline_access",
    resource,
  });

describe("GET /api/v1/me", () => {
  it("me lists only the credential's live workspaces, with scopes per workspace, for a key", async () => {
    const minted = await mintKey({ fx: w.fx, org: w.org, ws: w.wsA, owner: w.owner }, ["posts:read"]);
    const answer = await me(minted.key);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await dataOf(answer)).toEqual({
      principal: { kind: "api_key", name: "public posts test" },
      workspaces: [{ id: w.wsA, name: "Workspace A", scopes: ["posts:read"] }],
    });
  });

  it("me lists only the credential's live workspaces, with scopes per workspace, for a grant", async () => {
    const user = await member("me-grant", [w.wsA, w.wsB]);
    const issued = await tokenFor(user, [w.wsA, w.wsB]);
    const listed = (id: string, name: string) => ({ id, name, scopes: ["posts:read", "posts:create"] });
    const principal = { kind: "oauth_grant", name: await personName(user.id) };
    const both = [listed(w.wsA, "Workspace A"), listed(w.wsB, "Workspace B")];
    expect(await dataOf(await me(issued.access))).toEqual({
      principal,
      workspaces: [...both].sort((one, two) => (one.id < two.id ? -1 : 1)),
    });
    await w.fx.admin((a) =>
      a.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [w.wsB, user.id]),
    );
    expect(await dataOf(await me(issued.access))).toEqual({
      principal,
      workspaces: [listed(w.wsA, "Workspace A")],
    });
  });
});

describe("who pays for a grant that reaches no workspace yet", () => {
  it("is the person, and not the address", async () => {
    const user = await member("me-nowhere", [w.wsA]);
    const issued = await tokenFor(user, [w.wsA]);
    await w.fx.admin((a) => a.query("DELETE FROM app.workspace_members WHERE user_id = $1", [user.id]));
    const answer = await me(issued.access);
    expect(answer.status).toBe(200);
    const named = [...(answer.headers.get("ratelimit-policy") ?? "").matchAll(/"([a-z_]+)"/g)];
    expect(named.map((match) => match[1])).toEqual(["api_user"]);
  });
});

describe("what GET /api/v1/me leaves out and refuses", () => {
  it.each([
    ["archived", "archived_at = now()"],
    ["waiting to be deleted", "archived_at = now(), deletion_requested_at = now()"],
  ])("leaves a workspace that is %s out for a key and for a grant", async (state, change) => {
    const gone = await seedWorkspace(w.fx, w.org);
    const user = await member(`me-gone-${state.split(" ")[0]}`, [w.wsA, gone]);
    const issued = await tokenFor(user, [w.wsA, gone]);
    const who = { fx: w.fx, org: w.org, ws: w.wsA, owner: w.owner };
    const minted = await mintKey(who, ["posts:read"], { workspaces: [w.wsA, gone] });
    await w.fx.admin((a) => a.query(`UPDATE app.workspaces SET ${change} WHERE id = $1`, [gone]));
    for (const token of [minted.key, issued.access]) {
      const data = (await dataOf(await me(token))) as { workspaces: { id: string; name: string }[] };
      expect(data.workspaces.map(({ id, name }) => [id, name])).toEqual([[w.wsA, "Workspace A"]]);
    }
  });

  it("names no key that reaches no live workspace: name is null, never empty", async () => {
    const gone = await seedWorkspace(w.fx, w.org);
    const who = { fx: w.fx, org: w.org, ws: w.wsA, owner: w.owner };
    const minted = await mintKey(who, ["posts:read"], { workspaces: [gone] });
    await w.fx.admin((a) => a.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [gone]));
    const answer = await me(minted.key);
    expect(answer.status).toBe(200);
    expect(await dataOf(answer)).toEqual({ principal: { kind: "api_key", name: null }, workspaces: [] });
  });

  it("refuses an /mcp token on me and an API token on /mcp", async () => {
    const user = await member("me-audience", [w.wsA]);
    const forMcp = await tokenFor(user, [w.wsA], MCP);
    const forApi = await tokenFor(user, [w.wsA]);
    const refused = await me(forMcp.access);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/api/v1");
    const atMcp = await raw(w, "/mcp", { method: "POST", headers: bearer(forApi.access) });
    expect(atMcp.status).toBe(401);
  });

  it("answers 401 for a revoked grant and for no credential", async () => {
    const user = await member("me-revoked", [w.wsA]);
    const issued = await tokenFor(user, [w.wsA]);
    const grant = await w.fx.admin(
      async (a) =>
        (await a.query("SELECT id FROM app.oauth_workspace_grants WHERE user_id = $1", [user.id])).rows[0]
          ?.id as string,
    );
    const revoked = await raw(w, `/api/me/connected-apps/grants/${grant}`, {
      method: "DELETE",
      headers: { ...SAME_ORIGIN, cookie: user.cookie },
    });
    expect(revoked.status).toBeLessThan(300);
    expect((await me(issued.access)).status).toBe(401);
    expect((await raw(w, "/api/v1/me")).status).toBe(401);
  });
});
