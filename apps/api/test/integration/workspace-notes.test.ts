import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keyFor, type McpWorld, startMcpWorld } from "../support/mcp-world.js";
import { DEVICE_COOKIE, plantPortal } from "../support/portal.js";
import { errorOf } from "../support/public-posts-world.js";

let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 120_000);
afterAll(() => w.fx.close());

const path = (workspace: string) => `/api/v1/workspaces/${workspace}/notes`;
const ask = (who: { cookie: string }, method: string, workspace: string, version?: number, text?: string) =>
  w.fx.request(path(workspace), {
    method,
    headers: { cookie: who.cookie, ...(version === undefined ? {} : { "if-match": `"${version}"` }) },
    ...(text === undefined ? {} : { body: { text } }),
  });
const bodyOf = async (answer: Response) =>
  ((await answer.json()) as { data: { text: string; version: number } }).data;

describe("the workspace notes record", () => {
  it("lets an Admin and an Owner write, an Editor and a Viewer read only, and no other workspace's member read", async () => {
    const first = await ask(w.owner, "PUT", w.wsA, 1, "owner wrote this");
    const next = await ask(w.admin, "PUT", w.wsA, 2, "admin wrote this");
    const editor = await ask(w.editor, "PUT", w.wsA, 3, "editor tries");
    const viewer = await ask(w.viewer, "PUT", w.wsA, 3, "viewer tries");
    const reads = await Promise.all([w.editor, w.viewer].map((who) => ask(who, "GET", w.wsA)));
    const foreign = await ask(w.foreign, "GET", w.wsA);
    expect([first.status, next.status, editor.status, viewer.status]).toEqual([200, 200, 403, 403]);
    expect(reads.map((read) => read.status)).toEqual([200, 200]);
    expect(await Promise.all(reads.map(async (read) => (await bodyOf(read)).text))).toEqual([
      "admin wrote this",
      "admin wrote this",
    ]);
    expect([foreign.status, (await errorOf(foreign))?.code]).toEqual([404, "not_found"]);
  });

  it("never lets one workspace read or write the notes of another", async () => {
    await ask(w.owner, "PUT", w.wsB, 1, "notes of workspace b");
    const own = await bodyOf(await ask(w.owner, "GET", w.wsA));
    const other = await bodyOf(await ask(w.owner, "GET", w.wsB));
    expect([own.text.includes("workspace b"), other.text]).toEqual([false, "notes of workspace b"]);
  });
});

describe("the notes route and a portal session", () => {
  it("is not reachable by a portal session: no notes come back", async () => {
    await ask(w.owner, "PUT", w.wsA, 1, "private notes of the team");
    const portal = await plantPortal(w.fx, w.org, w.owner.id, { state: "consumed", workspace: w.wsA });
    const answer = await w.fx.request(path(w.wsA), {
      method: "GET",
      headers: { cookie: `${DEVICE_COOKIE}=${portal.device}` },
    });
    expect([401, 403, 404]).toContain(answer.status);
    expect(await answer.text()).not.toContain("private notes");
  });
});

describe("the workspace notes text and version", () => {
  it.each([
    ["2,000 ASCII characters", "a".repeat(2000), 200],
    ["2,001 ASCII characters", "a".repeat(2001), 400],
    ["2,000 Arabic letters", "ب".repeat(2000), 200],
    ["2,001 Arabic letters", "ب".repeat(2001), 400],
    ["2,000 emoji, each two UTF-16 units", "😀".repeat(2000), 200],
    ["2,001 emoji", "😀".repeat(2001), 400],
    ["a text holding a NUL character", "before\u0000after", 400],
  ])("counts code points: %s answers %s", async (_name, text, status) => {
    const fresh = await bodyOf(await ask(w.owner, "GET", w.wsA));
    const saved = await ask(w.owner, "PUT", w.wsA, fresh.version, text);
    expect(saved.status).toBe(status);
    if (status === 200) expect((await bodyOf(saved)).text).toBe(text);
  });

  it("answers 409 with the current version when If-Match is not it, and saves nothing", async () => {
    const current = await bodyOf(await ask(w.owner, "GET", w.wsA));
    const stale = await ask(w.admin, "PUT", w.wsA, current.version + 5, "lost update");
    const error = (await errorOf(stale)) as { code: string; details?: { current_version?: number } };
    expect(stale.status).toBe(409);
    expect(error.details?.current_version).toBe(current.version);
    expect((await bodyOf(await ask(w.owner, "GET", w.wsA))).text).not.toBe("lost update");
  });

  it("refuses a write with no If-Match and keeps the text out of the audit row", async () => {
    const missing = await ask(w.owner, "PUT", w.wsA, undefined, "no version");
    const current = await bodyOf(await ask(w.owner, "GET", w.wsA));
    const secret = "audit-must-not-hold-this-text";
    await ask(w.owner, "PUT", w.wsA, current.version, secret);
    const rows = await w.fx.admin((client) =>
      client.query(
        "SELECT row_to_json(a)::text AS line FROM app.audit_logs AS a WHERE a.workspace_id = $1 AND a.action = 'workspace.notes_saved'",
        [w.wsA],
      ),
    );
    expect(missing.status).toBe(428);
    expect(rows.rows.length).toBeGreaterThan(0);
    expect(rows.rows.map((row) => row.line).join("\n")).not.toContain(secret);
  });

  it("is refused to an API key: the notes route is for people in the app only", async () => {
    const minted = await keyFor(w, ["posts:read", "posts:schedule", "drafts:create"]);
    const current = await bodyOf(await ask(w.owner, "GET", w.wsA));
    const answer = await w.fx.request(path(w.wsA), {
      method: "PUT",
      headers: { authorization: `Bearer ${minted.key}`, "if-match": `"${current.version}"` },
      body: { text: "from a key" },
    });
    expect([401, 403]).toContain(answer.status);
    expect((await bodyOf(await ask(w.owner, "GET", w.wsA))).text).not.toBe("from a key");
  });
});
