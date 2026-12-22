import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessTokenHash } from "../../../src/auth/oauth-provider/tokens.js";
import { argsFor, call, type McpWorld, startMcpWorld, tokenFor } from "../../support/mcp-world.js";

// When a connected app last called: a tool call that names a workspace marks that workspace's grant and no other.
let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 120_000);
afterAll(() => w.fx.close());

const used = (token: string) =>
  w.fx.admin(async (a) => {
    const found = await a.query<{ workspace_id: string; last_used_at: Date | null }>(
      `SELECT g.workspace_id, g.last_used_at FROM app.oauth_workspace_grants AS g
         JOIN auth.oauth_access_token AS t ON t.client_id = g.client_id AND t.user_id = g.user_id
         WHERE t.token = $1`,
      [hashed(token)],
    );
    return new Map(found.rows.map((row) => [row.workspace_id, row.last_used_at]));
  });
const hashed = (token: string) => accessTokenHash(token) ?? "";

async function connected() {
  const token = await tokenFor(w, w.owner, [w.wsA, w.wsB], ["posts:read"]);
  expect([...(await used(token)).values()]).toEqual([null, null]);
  return token;
}

describe("the last use of a connected app over MCP", () => {
  it("is written on the named workspace's grant only, at most once a minute", async () => {
    const token = await connected();
    const listed = await call(w, token, "list_posts", argsFor("list_posts", w.wsA, w.channel));
    expect(listed.isError).toBe(false);
    const first = await used(token);
    expect(first.get(w.wsA)).toBeInstanceOf(Date);
    expect(first.get(w.wsB)).toBeNull();
    await call(w, token, "list_posts", argsFor("list_posts", w.wsA, w.channel));
    expect(await used(token)).toEqual(first);
  });

  it("does not fail the tool call when it cannot be written, and logs why", async () => {
    const token = await connected();
    await w.fx.admin((a) =>
      a.query(`CREATE FUNCTION app.refuse_mark_for_test() RETURNS trigger LANGUAGE plpgsql AS
                 $$ BEGIN RAISE EXCEPTION 'the mark is refused for this test'; END $$;
               CREATE TRIGGER refuse_mark_for_test BEFORE UPDATE OF last_used_at ON app.oauth_workspace_grants
                 FOR EACH ROW EXECUTE FUNCTION app.refuse_mark_for_test()`),
    );
    try {
      const listed = await call(w, token, "list_posts", argsFor("list_posts", w.wsA, w.channel));
      expect(listed.isError).toBe(false);
      expect(w.fx.logged.join("")).toContain("the last use of a connected app could not be written");
    } finally {
      await w.fx.admin((a) => a.query("DROP FUNCTION app.refuse_mark_for_test() CASCADE"));
    }
  });

  it("is not written by a tool that names no workspace", async () => {
    const token = await connected();
    expect((await call(w, token, "search", argsFor("search", w.wsA, w.channel))).isError).toBe(false);
    expect([...(await used(token)).values()]).toEqual([null, null]);
  });
});
