import { withKeyScope } from "@shoutory/db/context/scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessTokenHash } from "../../../src/auth/oauth-provider/tokens.js";
import { keyFor, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";
import { API, issue, MCP, seedClient } from "../../support/oauth-world.js";

let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 120_000);
afterAll(() => w.fx.close());

const pool = () => w.fx.db.pool("app");
async function grantOf(
  workspaces: string[],
  resource: string,
  who = w.owner,
  scopes = "drafts:create posts:read",
) {
  const clientId = await seedClient(w, { scopes: [...scopes.split(" "), "offline_access"] });
  const issued = await issue(w, who, { clientId, workspaceIds: workspaces, scope: scopes, resource });
  const rows = await w.fx.admin(
    async (a) =>
      (
        await a.query(
          "SELECT id, workspace_id FROM app.oauth_workspace_grants WHERE client_id = $1 ORDER BY workspace_id",
          [clientId],
        )
      ).rows as { id: string; workspace_id: string }[],
  );
  return { clientId, token: issued.access, hash: accessTokenHash(issued.access) as string, grants: rows };
}
const live = async (hash: string) =>
  (await pool().query("SELECT * FROM app.oauth_token_live($1)", [hash])).rows;
const workspacesOf = async (hash: string) =>
  (await pool().query("SELECT workspace_id FROM app.oauth_grant_workspaces($1)", [hash])).rows
    .map((row) => row.workspace_id as string)
    .sort();

describe("oauth_token_live, the door's lookup with no workspace", () => {
  it("sees a live token of the /mcp audience, and no revoked, unknown or /api token", async () => {
    const mcp = await grantOf([w.wsA], MCP);
    const api = await grantOf([w.wsA], API);
    const seen = await live(mcp.hash);
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0])).toContain(MCP);
    expect(JSON.stringify(await live(api.hash))).not.toContain(MCP);
    expect(await live("unknown-hash-1")).toEqual([]);
    await w.fx.admin((client) =>
      client.query("UPDATE auth.oauth_access_token SET revoked = now() WHERE token = $1", [mcp.hash]),
    );
    expect(await live(mcp.hash)).toEqual([]);
  });
});

describe("oauth_grant_workspaces, the live read set of a token", () => {
  it("lists the workspaces of live grants only, never a revoked grant's or another member's", async () => {
    const mine = await grantOf([w.wsA, w.wsB], MCP);
    const foreign = await grantOf([w.other], MCP, w.foreign);
    expect(await workspacesOf(mine.hash)).toEqual([w.wsA, w.wsB].sort());
    expect(await workspacesOf(foreign.hash)).toEqual([w.other]);
    const second = mine.grants.find((grant) => grant.workspace_id === w.wsB);
    await w.fx.admin((client) =>
      client.query("UPDATE app.oauth_workspace_grants SET revoked_at = now() WHERE id = $1", [second?.id]),
    );
    expect(await workspacesOf(mine.hash)).toEqual([w.wsA]);
    expect(await workspacesOf("unknown-hash-2")).toEqual([]);
  });

  it("is callable by the app role only", async () => {
    const found = await w.fx.admin((client) =>
      client.query(
        `SELECT has_function_privilege('public', 'app.oauth_grant_workspaces(text)', 'EXECUTE') AS everyone,
                has_function_privilege('public', 'app.oauth_token_live(text)', 'EXECUTE') AS door`,
      ),
    );
    expect(found.rows[0]).toEqual({ everyone: false, door: false });
  });
});

describe("an OAuth grant as the principal of the media and approval definers", () => {
  it("registers media in its own workspace and is refused in another one", async () => {
    const mine = await grantOf([w.wsA], MCP);
    const grant = mine.grants[0]?.id as string;
    const register = (workspace: string) =>
      withKeyScope(
        pool(),
        { kind: "oauth_client", keyId: grant, scopes: ["drafts:create"] },
        { target: workspace, write: true },
        (tx) =>
          tx.query(
            "SELECT app.media_register($1, 'grant.png', 'image/png', 'upload', NULL, NULL, NULL, 10, NULL) AS id",
            [workspace],
          ),
      );
    const own = await register(w.wsA);
    const other = await register(w.wsB);
    expect(own.ok).toBe(true);
    expect(other).toEqual({ ok: false, denial: "not_found" });
  });

  it("keeps the API-key principal working as before, and refuses a key outside its workspace list", async () => {
    const key = await keyFor(w, ["drafts:create"], { workspaces: [w.ws] });
    const register = (workspace: string) =>
      withKeyScope(
        pool(),
        { kind: "api_key", keyId: key.id, scopes: ["drafts:create"] },
        { target: workspace, write: true },
        (tx) =>
          tx.query(
            "SELECT app.media_register($1, 'key.png', 'image/png', 'upload', NULL, NULL, NULL, 10, NULL) AS id",
            [workspace],
          ),
      );
    expect([(await register(w.ws)).ok, (await register(w.wsB)).ok]).toEqual([true, false]);
  });

  it("names the consenting member as the acting user of a grant, as a key's creator is for a key", async () => {
    const mine = await grantOf([w.wsA], MCP, w.viewer, "posts:read");
    const key = await keyFor(w, ["posts:read"], { creator: w.owner });
    const actor = (id: string) =>
      w.fx.admin(
        async (c) => (await c.query("SELECT app.acting_user($1) AS person", [id])).rows[0]?.person as string,
      );
    expect([await actor(mine.grants[0]?.id as string), await actor(key.id)]).toEqual([
      w.viewer.id,
      w.owner.id,
    ]);
  });
});
