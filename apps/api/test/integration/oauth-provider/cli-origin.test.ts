import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { login, seedCli } from "../../support/device-world.js";
import { keyFor, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";
import { issue, seedClient } from "../../support/oauth-world.js";
import { bearer, dataOf, idem, postsPath, send, variantOf } from "../../support/public-posts-world.js";

// A post says where it came from by the credential that made it, never by anything the caller says about itself.
let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
  await seedCli(w);
}, 120_000);
afterAll(() => w.fx.close());

const SCOPES = "offline_access posts:read posts:create drafts:create";

async function otherApp(): Promise<string> {
  const clientId = await seedClient(w, { scopes: SCOPES.split(" ") });
  const issued = await issue(w, w.owner, { clientId, workspaceIds: [w.ws], scope: SCOPES });
  return issued.access;
}

const CREDENTIALS = [
  ["a command line login", "cli", async () => (await login(w, w.owner, [w.ws], SCOPES)).access],
  ["an API key", "api", async () => (await keyFor(w, ["posts:create", "drafts:create"])).key],
  ["another app's token", "api", otherApp],
] as const;

describe("the origin of a post made through the API", () => {
  it.each(CREDENTIALS)("%s sending the command line's user agent makes it %s", async (_what, origin, get) => {
    const answer = await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(await get()), ...idem(), "user-agent": "shoutory-cli/1.0.0" },
      body: { draft: { variants: [variantOf(w.channel)] } },
    });
    expect(answer.status).toBe(201);
    const { id } = await dataOf(answer);
    const made = await w.fx.admin((a) => a.query("SELECT origin FROM app.posts WHERE id = $1", [id]));
    expect(made.rows).toEqual([{ origin }]);
  });
});
