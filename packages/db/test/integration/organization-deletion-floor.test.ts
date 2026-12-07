import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantClient, plantOrganization } from "../support/clients-seed.js";
import { GRACE_DAYS, later, plantScene, SQL, subjectHmac } from "../support/erasure-seed.js";

const t = approvalDb();

const ask = (org: string, who: string, typed: string, now = new Date()) =>
  t.exec({ principalKind: "user" as const, principalId: who, organizationId: org }, SQL.requestOrgDeletion, [
    org,
    typed,
    now,
    requestId(),
    IP,
    subjectHmac(org),
  ]);
const restore = (org: string, who: string, now = new Date()) =>
  t.exec({ principalKind: "user" as const, principalId: who, organizationId: org }, SQL.restoreOrg, [
    org,
    now,
    requestId(),
    IP,
  ]);
const nameOf = async (org: string) =>
  (await t.rows("SELECT name FROM app.organizations WHERE id = $1", [org]))[0]?.name as string;
const requestedOf = async (org: string) =>
  (await t.rows("SELECT deletion_requested_at FROM app.organizations WHERE id = $1", [org]))[0]
    ?.deletion_requested_at as Date | null;
const workspaceRow = async (ws: string) =>
  (await t.rows("SELECT deletion_requested_at, archived_at FROM app.workspaces WHERE id = $1", [ws]))[0] as {
    deletion_requested_at: Date | null;
    archived_at: Date | null;
  };

describe("starting an organization deletion", () => {
  it.each([
    ["the wrong typed name", "team", "not the name"],
    ["a personal organization", "personal", undefined],
  ])("refuses %s with a validation error and changes nothing", async (_what, type, typed) => {
    const { org, owner } = await t.admin((client) => plantOrganization(client, { type }));
    const ws = await t.admin((client) => plantClient(client, org, "deletion-refused"));
    const answer = await ask(org, owner, typed ?? (await nameOf(org)));
    expect(answer.error?.code).toBe("22023");
    expect(await requestedOf(org)).toBeNull();
    expect((await workspaceRow(ws)).deletion_requested_at).toBeNull();
  });
});

describe("restoring an organization", () => {
  it("puts every workspace back inside the grace, and one archived beforehand stays archived", async () => {
    const a = await t.admin((client) => plantScene(client, "org-restore-inside"));
    const kept = await t.admin((client) => plantClient(client, a.org, "org-restore-archived"));
    await t.admin((client) =>
      client.query("UPDATE app.workspaces SET archived_at = now() - interval '2 days' WHERE id = $1", [kept]),
    );
    const before = (await workspaceRow(kept)).archived_at;
    const owner = (
      await t.rows(
        "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
        [a.org],
      )
    )[0]?.user_id as string;
    expect((await ask(a.org, owner, await nameOf(a.org))).error).toBeUndefined();
    expect((await workspaceRow(kept)).deletion_requested_at).toBeInstanceOf(Date);

    expect((await restore(a.org, owner, later(GRACE_DAYS - 1))).error).toBeUndefined();
    expect(await requestedOf(a.org)).toBeNull();
    expect(await workspaceRow(a.ws)).toEqual({ deletion_requested_at: null, archived_at: null });
    expect(await workspaceRow(kept)).toEqual({ deletion_requested_at: null, archived_at: before });
  });

  it("is refused after the grace and for anyone but the Owner", async () => {
    const a = await t.admin((client) => plantScene(client, "org-restore-late"));
    const owner = (
      await t.rows(
        "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
        [a.org],
      )
    )[0]?.user_id as string;
    await ask(a.org, owner, await nameOf(a.org));
    expect((await restore(a.org, a.admin)).error?.code).toBe("42501");
    const late = await restore(a.org, owner, later(GRACE_DAYS + 1));
    expect([late.error?.code, late.error?.message]).toEqual(["SH409", "restore_organization: not_in_grace"]);
    expect(await requestedOf(a.org)).toBeInstanceOf(Date);
  });
});
