import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keyFor, type McpWorld, startMcpWorld, tokenFor } from "../support/mcp-world.js";
import { issue, seedClient } from "../support/oauth-world.js";
import { DEVICE_COOKIE, plantPortal } from "../support/portal.js";
import { bearer, send, type User } from "../support/public-posts-world.js";

// The words a workspace avoids: one list a workspace, changed only by a person who manages its settings.
let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 60_000);
afterAll(() => w.fx.close());

const path = (workspace: string) => `/api/v1/workspaces/${workspace}/brand-kit`;
const read = (who: User, workspace: string) =>
  send(w, "GET", path(workspace), { headers: { cookie: who.cookie } });
const kitOf = async (who: User, workspace: string) => {
  const answer = await read(who, workspace);
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { data: { banned_words: string[]; version: number } }).data;
};
const save = async (who: User, workspace: string, words: string[]) => {
  const { version } = await kitOf(who, workspace);
  return send(w, "PUT", path(workspace), {
    headers: { cookie: who.cookie, "if-match": `"${version}"` },
    body: { banned_words: words },
  });
};
const write = (headers: Record<string, string>) =>
  send(w, "PUT", path(w.wsA), {
    headers: { ...headers, "if-match": '"1"' },
    body: { banned_words: ["written-from-outside"] },
  });

describe("a workspace and its brand kit", () => {
  it("never reads or writes another workspace's list", async () => {
    expect((await save(w.owner, w.wsA, ["only-of-a"])).status).toBe(200);
    expect((await save(w.owner, w.wsB, ["only-of-b"])).status).toBe(200);
    expect((await kitOf(w.owner, w.wsA)).banned_words).toEqual(["only-of-a"]);
    expect((await kitOf(w.owner, w.wsB)).banned_words).toEqual(["only-of-b"]);
    expect((await read(w.foreign, w.wsA)).status).toBe(404);
    const across = await write({ cookie: w.foreign.cookie });
    expect(across.status).toBe(404);
    expect((await kitOf(w.owner, w.wsA)).banned_words).toEqual(["only-of-a"]);
  });
});

describe("who writes the brand kit", () => {
  it.each(["owner", "admin"] as const)("lets the %s save it", async (seat) => {
    expect((await save(w[seat], w.wsA, [`word-of-${seat}`])).status).toBe(200);
  });

  it.each(["editor", "viewer"] as const)("lets the %s read it and refuses the save", async (seat) => {
    const answer = await save(w[seat], w.wsA, ["not-allowed"]);
    expect(answer.status).toBe(403);
    expect((await kitOf(w.owner, w.wsA)).banned_words).not.toContain("not-allowed");
  });

  const outsiders = {
    "an API key": async () => bearer((await keyFor(w, ["posts:read", "drafts:create"])).key),
    "an app's grant": async () => {
      const clientId = await seedClient(w, { scopes: ["drafts:create", "offline_access"] });
      const issued = await issue(w, w.owner, { clientId, workspaceIds: [w.wsA], scope: "drafts:create" });
      return bearer(issued.access);
    },
    "an MCP token": async () => bearer(await tokenFor(w, w.owner, [w.wsA], ["drafts:create"])),
    "a portal session": async () => {
      const portal = await plantPortal(w.fx, w.org, w.owner.id, { state: "consumed", workspace: w.wsA });
      return { cookie: `${DEVICE_COOKIE}=${portal.device}` };
    },
  };

  it.each(Object.keys(outsiders) as (keyof typeof outsiders)[])("refuses a save from %s", async (who) => {
    expect((await save(w.owner, w.wsA, ["kept-as-it-is"])).status).toBe(200);
    const answer = await write(await outsiders[who]());
    expect([401, 403]).toContain(answer.status);
    expect((await kitOf(w.owner, w.wsA)).banned_words).toEqual(["kept-as-it-is"]);
  });
});
