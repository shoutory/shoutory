import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

const SAVE = "SELECT * FROM app.brand_kit_save($1, $2::text[], $3)";
const READ = "SELECT banned_words FROM app.brand_kits WHERE workspace_id = $1";

async function twoKits() {
  return t.admin(async (admin) => {
    const ws = await freshWorkspace(admin);
    const other = await freshWorkspace(admin);
    for (const [workspace, word] of [
      [ws, "word-of-one"],
      [other, "word-of-two"],
    ]) {
      await admin.query("INSERT INTO app.brand_kits (workspace_id, banned_words) VALUES ($1, ARRAY[$2])", [
        workspace,
        word,
      ]);
    }
    return { ws, other };
  });
}

describe("brand_kits row security and its write definer", () => {
  it("lets a member read its own row, and hides it from another workspace and from a portal principal", async () => {
    const made = await twoKits();
    const own = await t.exec(seat(U.viewer, made.ws), READ, [made.ws]);
    const across = await t.exec(seat(U.viewer, made.ws), READ, [made.other]);
    const portal = await t.exec({ principalKind: "portal", workspaceIds: [made.ws] }, READ, [made.ws]);
    expect(own.rows.map((row) => row.banned_words)).toEqual([["word-of-one"]]);
    expect(across.rows).toEqual([]);
    expect(portal.rows).toEqual([]);
  });

  it("is written only through the definer, by a person who manages the workspace's settings", async () => {
    const made = await twoKits();
    const direct = await t.exec(
      seat(U.admin, made.ws),
      "UPDATE app.brand_kits SET banned_words = '{}' WHERE workspace_id = $1",
      [made.ws],
    );
    const editor = await t.exec(seat(U.editor, made.ws), SAVE, [made.ws, ["by-an-editor"], 1]);
    // A person with no seat in the workspace.
    const across = await t.exec(seat(U.outsider, made.ws), SAVE, [made.other, ["from-outside"], 1]);
    const portal = await t.exec({ principalKind: "portal", workspaceIds: [made.ws] }, SAVE, [
      made.ws,
      ["by-a-client"],
      1,
    ]);
    const job = await t.exec(
      { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger", workspaceIds: [made.ws] },
      SAVE,
      [made.ws, ["by-a-job"], 1],
    );
    expect([direct, editor, across, portal, job].map((answer) => answer.error?.code)).toEqual([
      "42501",
      "42501",
      "42501",
      "42501",
      "42501",
    ]);
  });
});
