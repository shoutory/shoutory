import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

const enter = (name: string, need: string | number | null, ws: string) =>
  t.admin((client) => client.query(`SELECT app.${name}('probe', $1, $2, $3)`, [ws, U.owner, need]));

describe("a caller that names nothing it needs", () => {
  it.each([
    { name: "permission_enter", held: "settings.manage" },
    { name: "permission_enter_any", held: "settings.manage" },
    { name: "tenancy_enter", held: 1 },
  ])("is refused by $name, which lets the same person in for what they hold", async ({ name, held }) => {
    const ws = await t.admin(freshWorkspace);
    await expect(enter(name, held, ws)).resolves.toBeDefined();
    await expect(enter(name, null, ws)).rejects.toMatchObject({ code: "SH403" });
  });
});
