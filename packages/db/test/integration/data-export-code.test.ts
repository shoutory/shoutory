import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";

const t = approvalDb();

describe("the data export permission code", () => {
  it("is a grantable code of the fourth tier, like settings.manage", async () => {
    const [code] = await t.rows(
      "SELECT tier, owner_only FROM app.permission_codes WHERE code = 'data.export'",
    );
    expect(code).toEqual({ tier: 4, owner_only: false });
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["approver", false],
    ["viewer", false],
  ])("the built-in %s role holds it: %s", async (key, holds) => {
    const [role] = await t.rows(
      "SELECT 'data.export' = ANY (permissions) AS holds FROM app.roles WHERE workspace_id IS NULL AND key = $1",
      [key],
    );
    expect(role?.holds).toBe(holds);
  });
});
