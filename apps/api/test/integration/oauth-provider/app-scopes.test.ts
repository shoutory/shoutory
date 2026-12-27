import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  argsFor,
  call,
  keyFor,
  type McpWorld,
  rpc,
  startMcpWorld,
  tokenFor,
} from "../../support/mcp-world.js";
import { approve, authorize, exchange, MCP, METADATA, raw, seedClient } from "../../support/oauth-world.js";

// An app is never offered or given the right to manage webhooks; a key holds it as before.
const MANAGE = "webhooks:manage";
const WEBHOOK_TOOLS = ["list_webhooks", "save_webhook", "delete_webhook", "test_webhook"] as const;

let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 120_000);
afterAll(() => w.fx.close());

describe("the right to manage webhooks and an app", () => {
  it.each([
    ["the authorization server's metadata", "/.well-known/oauth-authorization-server/api/auth"],
    ["the protected resource's metadata", METADATA("/mcp")],
  ])("is not listed in %s", async (_name, path) => {
    const listed = ((await (await raw(w, path)).json()) as { scopes_supported: string[] }).scopes_supported;
    expect(listed).toContain("posts:read");
    expect(listed).not.toContain(MANAGE);
  });

  it("is left out of the grant of an app that asks for it, and the token answer names what was granted", async () => {
    const scope = `posts:read ${MANAGE}`;
    const clientId = await seedClient(w, { scopes: ["posts:read", MANAGE] });
    const approved = await approve(w, w.owner, { clientId, workspaceIds: [w.ws], scope, resource: MCP });
    const issued = await exchange(w, { clientId, ...approved, resource: MCP });
    expect(String(issued.body.scope).split(" ")).toEqual(["posts:read"]);
  });

  it("is refused as invalid_scope to an app that asks for nothing else", async () => {
    const clientId = await seedClient(w, { scopes: [MANAGE] });
    const answer = await authorize(w, w.owner, { clientId, scope: MANAGE, resource: MCP });
    expect(answer.headers.get("location")).toContain("error=invalid_scope");
  });

  // A challenge for a scope that is never granted would send the app to sign in again without end.
  it.each(WEBHOOK_TOOLS)("answers an app's call of %s with a refusal and no challenge", async (tool) => {
    const token = await tokenFor(w, w.owner, [w.ws], ["posts:read"]);
    const answer = await call(w, token, tool, argsFor(tool, w.ws, w.channel));
    expect([answer.isError || answer.status >= 400, answer.challenge]).toEqual([true, null]);
    expect(answer.body).not.toContain("www_authenticate");
  });

  it("says on each webhook tool that it works with an API key only", async () => {
    const key = await keyFor(w, ["posts:read"]);
    const listed = (await (await rpc(w, "tools/list", {}, { auth: key.key })).json()) as {
      result: { tools: { name: string; description: string }[] };
    };
    const said = listed.result.tools.filter((tool) =>
      (WEBHOOK_TOOLS as readonly string[]).includes(tool.name),
    );
    expect(said.map((tool) => /API key/.test(tool.description))).toEqual([true, true, true, true]);
  });
});
