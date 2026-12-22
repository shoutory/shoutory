import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requestLogSettled } from "../../../src/routes/define-route.js";
import { argsFor, call, keyFor, type McpWorld, rpc, startMcpWorld, TOOLS } from "../../support/mcp-world.js";

let w: McpWorld;
let key: string;
beforeAll(async () => {
  w = await startMcpWorld();
  key = (await keyFor(w, ["posts:read", "channels:read"])).key;
}, 120_000);
afterAll(() => w.fx.close());

// The last row of each table for the MCP route, read after the log has settled.
async function lastRows() {
  await requestLogSettled(w.fx.app);
  const read = async (table: string) =>
    (
      await w.fx.admin((c) =>
        c.query(`SELECT route, status, tool FROM app.${table} WHERE route = '/mcp' ORDER BY at DESC LIMIT 1`),
      )
    ).rows[0] as { route: string; status: number; tool: string | null } | undefined;
  return { workspace: await read("api_request_log"), instance: await read("api_request_log_instance") };
}
async function clear() {
  await requestLogSettled(w.fx.app);
  await w.fx.admin(async (c) => {
    await c.query("DELETE FROM app.api_request_log WHERE route = '/mcp'");
    await c.query("DELETE FROM app.api_request_log_instance WHERE route = '/mcp'");
  });
}

describe("every tool of the registry", () => {
  it.each(TOOLS)("writes the row of a call of %s", async (tool) => {
    await clear();
    await call(w, key, tool, argsFor(tool, w.ws, w.channel));
    const { workspace, instance } = await lastRows();
    expect((workspace ?? instance)?.tool).toBe(tool);
  });
});

describe("the request log of an MCP call", () => {
  it.each(["list_channels", "get_workspace_context"])(
    "names the registry tool %s on the workspace row of a tools/call that names a workspace",
    async (tool) => {
      await clear();
      await call(w, key, tool, { workspace_id: w.ws });
      const { workspace, instance } = await lastRows();
      expect([workspace?.tool, instance]).toEqual([tool, undefined]);
    },
  );

  it("writes one instance row for search and fetch, which name no workspace", async () => {
    await clear();
    await call(w, key, "search", { query: "anything" });
    const { workspace, instance } = await lastRows();
    expect([workspace, instance?.tool]).toEqual([undefined, "search"]);
  });

  it("leaves the tool null for a request that is not tools/call", async () => {
    await clear();
    await rpc(w, "tools/list", {}, { auth: key });
    const { workspace, instance } = await lastRows();
    expect((workspace ?? instance)?.tool).toBeNull();
  });

  it.each([
    ["an unknown tool", "delete_everything"],
    ["injected text", "list_channels'); DROP TABLE app.api_request_log; --"],
  ])("never stores a client-sent name outside the registry (%s)", async (_label, name) => {
    await clear();
    await call(w, key, name, { workspace_id: w.ws });
    const { workspace, instance } = await lastRows();
    expect((workspace ?? instance)?.tool ?? null).toBeNull();
    const text = (
      await w.fx.admin((c) => c.query("SELECT row_to_json(l)::text AS t FROM app.api_request_log AS l"))
    ).rows
      .map((row) => row.t)
      .join("");
    expect(text).not.toContain("delete_everything");
  });

  it("keeps the tool column closed: the database refuses a value that is not a registry name", async () => {
    const insert = (tool: string, id: string) =>
      w.fx.admin((c) =>
        c.query(
          `INSERT INTO app.api_request_log_instance (principal_kind, principal_id, route, method, status, duration_ms, request_id, tool)
           VALUES ('service', gen_random_uuid(), '/mcp', 'POST', 200, 1, $2, $1)`,
          [tool, id],
        ),
      );
    await insert("list_channels", "req-closed-tool-1");
    await expect(insert("delete_everything", "req-closed-tool-2")).rejects.toThrow(
      /tool_check|violates check/,
    );
  });
});
