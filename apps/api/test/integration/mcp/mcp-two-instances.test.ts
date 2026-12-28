import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { argsFor, call, keyFor, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";

// The endpoint keeps no session: a client's requests may be answered by any instance over one database.
let w: McpWorld;
let second: McpWorld;
let key: string;
beforeAll(async () => {
  w = await startMcpWorld();
  second = { ...w, fx: { ...w.fx, app: w.fx.appOn(undefined) } };
  key = (await keyFor(w, ["posts:read", "drafts:create"])).key;
}, 120_000);
afterAll(() => w.fx.close());

const listed = async (from: McpWorld) => {
  const answer = await call(from, key, "list_posts", argsFor("list_posts", w.ws, w.channel));
  expect(answer.isError, answer.body).toBe(false);
  return (answer.data?.posts ?? []).map((post) => post.post_id ?? post.id);
};

describe("two instances over one database", () => {
  it("both answer one client, and what a tool writes on one the other reads", async () => {
    expect(second.fx.app).not.toBe(w.fx.app);
    const before = await listed(second);

    const made = await call(w, key, "create_draft", argsFor("create_draft", w.ws, w.channel));

    expect(made.data?.outcome, made.body).toBe("drafted");
    const id = made.data?.post_id as string;
    expect(before).not.toContain(id);
    expect(await listed(second)).toContain(id);
  });
});
