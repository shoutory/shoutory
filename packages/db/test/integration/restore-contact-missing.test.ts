import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace } from "../support/approval-seed.js";
import { jobAs } from "../support/erasure-seed.js";
import { plantContact } from "../support/portal-seed.js";

const t = approvalDb();

// Replaying the switching off of a client contact after a restore. An empty answer counts for nothing in the report.
const replay = (ws: string, contact: string) =>
  t.exec(
    jobAs("restore"),
    "SELECT app.restore_access_contact($1, 'portal.contact_disabled', $2, $3) AS note",
    [randomUUID(), ws, contact],
    "worker",
  );

describe("a contact missing from a restored copy", () => {
  it("is not reported as replayed, where one the copy holds is", async () => {
    const { ws, contact } = await t.admin(async (client) => {
      const made = await freshWorkspace(client);
      return { ws: made, contact: await plantContact(client, made) };
    });
    expect((await replay(ws, randomUUID())).rows).toEqual([{ note: "" }]);
    expect((await replay(ws, contact)).rows).toEqual([{ note: null }]);
    expect(await t.rows("SELECT status FROM app.portal_contacts WHERE id = $1", [contact])).toEqual([
      { status: "disabled" },
    ]);
  });
});
