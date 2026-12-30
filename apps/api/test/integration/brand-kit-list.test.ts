import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type McpWorld, startMcpWorld } from "../support/mcp-world.js";
import { send } from "../support/public-posts-world.js";

// What the list of words to avoid accepts, how a stale save is answered, and what a save leaves behind.
let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 60_000);
afterAll(() => w.fx.close());

const path = (workspace: string) => `/api/v1/workspaces/${workspace}/brand-kit`;
const read = async (workspace = w.wsA) => {
  const answer = await send(w, "GET", path(workspace), { headers: { cookie: w.owner.cookie } });
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { data: { banned_words: string[]; version: number } }).data;
};
const put = (words: string[], version: number) =>
  send(w, "PUT", path(w.wsA), {
    headers: { cookie: w.owner.cookie, "if-match": `"${version}"` },
    body: { banned_words: words },
  });
type Failed = { error: { code: string; details?: Record<string, unknown> } };

describe("the list of words to avoid", () => {
  it("keeps the words trimmed and counts each save", async () => {
    const { version } = await read();
    const answer = await put(["  Cheap ", "عرض"], version);
    expect(answer.status).toBe(200);
    expect((await read()).banned_words).toEqual(["Cheap", "عرض"]);
    expect((await read()).version).toBe(version + 1);
  });

  it.each([
    ["an empty word", ["sale", "   "], "banned_words.1", "too_short"],
    ["a word of 61 characters", ["a".repeat(61)], "banned_words.0", "too_long"],
    ["a repeat in other case", ["Cheap", "cheap"], "banned_words.1", "not_allowed"],
    ["a repeat with vowel signs and tatweel", ["عرض", "عَـرْض"], "banned_words.1", "not_allowed"],
    ["a 201st word", Array.from({ length: 201 }, (_, at) => `word ${at}`), "banned_words.200", "too_long"],
  ])("refuses %s and names its place", async (_what, words, field, rule) => {
    const before = await read();
    const answer = await put(words, before.version);
    expect(answer.status).toBe(400);
    expect(((await answer.json()) as Failed).error.details).toMatchObject({ field, rule });
    expect((await read()).banned_words).toEqual(before.banned_words);
  });
});

describe("saving the list of words to avoid", () => {
  it("answers a stale save with the version to reload and keeps the list", async () => {
    const { version } = await read();
    expect((await put(["first"], version)).status).toBe(200);
    const stale = await put(["second"], version);
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as Failed).error.details).toMatchObject({
      reason: "version_changed",
      current_version: version + 1,
    });
    expect((await read()).banned_words).toEqual(["first"]);
  });

  it("records a save in the audit trail without the words", async () => {
    const { version } = await read();
    expect((await put(["secret-launch-name"], version)).status).toBe(200);
    const rows = await w.fx.admin(async (client) =>
      (
        await client.query(
          "SELECT row_to_json(a)::text AS line FROM app.audit_logs AS a WHERE a.workspace_id = $1 AND a.action = 'workspace.brand_kit_saved'",
          [w.wsA],
        )
      ).rows.map((row) => String(row.line)),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.join("\n")).not.toContain("secret-launch-name");
  });
});
