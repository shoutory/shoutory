import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantHolderOf } from "../support/custom-roles-seed.js";
import { asUser, OA, OB, U, WA, WB } from "../support/members-seed.js";

const t = approvalDb();

const ORG_SAVE = `SELECT app.organization_branding_save($1, $2, $3, $4, $5, $6, NULL, NULL, $7, $8, $9, $10)`;
const WS_SAVE = `SELECT app.workspace_branding_save($1, $2, $3, $4, $5, NULL, $6, $7)`;
const COLOURS = ["#0b5fd1", "#ffffff", "#8ab4ff", "#101010"] as const;

interface OrgInput {
  name?: string;
  address?: string | null;
  sender?: string | null;
  colours?: readonly string[];
}
const saveOrg = (who: string, org: string, o: OrgInput = {}) =>
  t.exec(asUser(who), ORG_SAVE, [
    org,
    o.name ?? "Acme Social",
    ...(o.colours ?? COLOURS),
    o.address === undefined ? "hello@acme.example.test" : o.address,
    o.sender === undefined ? "Acme Social" : o.sender,
    requestId(),
    IP,
  ]);
const saveWs = (who: string, ws: string) => t.exec(asUser(who), WS_SAVE, [ws, ...COLOURS, requestId(), IP]);

const orgRow = async (org: string) =>
  (await t.rows("SELECT * FROM app.organization_branding WHERE organization_id = $1", [org]))[0];

const plantOrgRow = (org: string, name: string) =>
  t.admin((client) =>
    client.query(
      `INSERT INTO app.organization_branding (organization_id, product_name) VALUES ($1, $2)
       ON CONFLICT (organization_id) DO NOTHING`,
      [org, name],
    ),
  );
const plantWsRow = (ws: string) =>
  t.admin((client) =>
    client.query("INSERT INTO app.workspace_branding (workspace_id) VALUES ($1) ON CONFLICT DO NOTHING", [
      ws,
    ]),
  );

const inOrg = (user: string, organizationId: string) => ({
  principalKind: "user" as const,
  principalId: user,
  organizationId,
});
const inWorkspace = (user: string, organizationId: string, ws: string) => ({
  ...inOrg(user, organizationId),
  workspaceIds: [ws],
});

describe("organization branding: rows are the organization's own", () => {
  it("a member of organization B reads none of organization A's row, and a member of A reads it", async () => {
    await plantOrgRow(OA, "Brand A");
    await plantOrgRow(OB, "Brand B");
    const theirs = await t.exec(
      inOrg(U.bOwner, OB),
      "SELECT product_name FROM app.organization_branding WHERE organization_id = $1",
      [OA],
    );
    const mine = await t.exec(inOrg(U.orgOwner, OA), "SELECT product_name FROM app.organization_branding");
    expect([theirs.error, theirs.rows]).toEqual([undefined, []]);
    expect(mine.rows).toEqual([{ product_name: "Brand A" }]);
  });

  it.each([
    ["insert", "INSERT INTO app.organization_branding (organization_id) VALUES ($1)"],
    ["update", "UPDATE app.organization_branding SET product_name = 'x' WHERE organization_id = $1"],
    ["delete", "DELETE FROM app.organization_branding WHERE organization_id = $1"],
  ])("the app role holds no %s privilege on the table (definers only)", async (_name, sql) => {
    const answer = await t.exec(inOrg(U.orgOwner, OA), sql, [OA]);
    expect(answer.error?.code).toBe("42501");
  });

  it("the worker role holds no write privilege on it either", async () => {
    const job = { principalKind: "job" as const, principalId: U.owner, jobPurpose: "maintenance" };
    const answer = await t.exec(
      job,
      "UPDATE app.organization_branding SET sender_verified_at = now()",
      [],
      "worker",
    );
    expect(answer.error?.code).toBe("42501");
  });
});

describe("workspace branding: rows are the workspace's own", () => {
  it("a member of workspace B reads none of workspace A's row, and a member of A reads it", async () => {
    await plantWsRow(WA);
    await plantWsRow(WB);
    const theirs = await t.exec(
      inWorkspace(U.bOwner, OB, WB),
      "SELECT workspace_id FROM app.workspace_branding WHERE workspace_id = $1",
      [WA],
    );
    const mine = await t.exec(
      inWorkspace(U.editor, OA, WA),
      "SELECT workspace_id FROM app.workspace_branding",
    );
    expect([theirs.error, theirs.rows]).toEqual([undefined, []]);
    expect(mine.rows).toEqual([{ workspace_id: WA }]);
  });

  it.each([
    ["insert", "INSERT INTO app.workspace_branding (workspace_id) VALUES ($1)"],
    ["update", "UPDATE app.workspace_branding SET primary_light = '#000000' WHERE workspace_id = $1"],
    ["delete", "DELETE FROM app.workspace_branding WHERE workspace_id = $1"],
  ])("the app role holds no %s privilege on the table (definers only)", async (_name, sql) => {
    const answer = await t.exec(inWorkspace(U.owner, OA, WA), sql, [WA]);
    expect(answer.error?.code).toBe("42501");
  });

  it("a portal principal reads nothing from the table", async () => {
    await plantWsRow(WA);
    const portal = { principalKind: "portal" as const, portalGrantId: U.owner, workspaceIds: [WA] };
    const answer = await t.exec(portal, "SELECT workspace_id FROM app.workspace_branding");
    expect([answer.error, answer.rows]).toEqual([undefined, []]);
  });
});

describe("the organization branding writer: who may call it", () => {
  it.each([
    ["an organization Owner", () => U.orgOwner],
    ["an organization Admin", () => U.orgAdmin],
  ])("%s saves, and the saved row is the organization's", async (_who, user) => {
    expect((await saveOrg(user(), OA)).error).toBeUndefined();
    expect(await orgRow(OA)).toMatchObject({
      organization_id: OA,
      product_name: "Acme Social",
      primary_light: "#0b5fd1",
      on_primary_light: "#ffffff",
      primary_dark: "#8ab4ff",
      on_primary_dark: "#101010",
      sender_address: "hello@acme.example.test",
      sender_name: "Acme Social",
    });
  });

  it.each([
    ["a member of another organization", () => U.bOwner],
    ["a workspace member who is no organization member", () => U.editor],
    ["a workspace Owner who is no organization member", () => U.owner],
  ])("%s is refused", async (_who, user) => {
    expect((await saveOrg(user(), OA)).error?.code).toBe("42501");
  });

  it("an organization member below Admin is too low", async () => {
    await t.admin((client) =>
      client.query(
        `INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'member')
         ON CONFLICT DO NOTHING`,
        [OA, U.viewer],
      ),
    );
    expect((await saveOrg(U.viewer, OA)).error?.code).toBe("SH403");
  });

  it.each([
    ["a job", { principalKind: "job" as const, principalId: U.orgOwner, jobPurpose: "maintenance" }],
    ["a portal principal", { principalKind: "portal" as const, portalGrantId: U.orgOwner }],
  ])("%s is refused", async (_who, ctx) => {
    const answer = await t.exec(ctx, ORG_SAVE, [OA, "x", ...COLOURS, null, null, requestId(), IP]);
    expect(answer.error?.code).toBe("42501");
  });
});

describe("the organization branding writer: what it writes", () => {
  it("saving again replaces the values and keeps one row", async () => {
    await saveOrg(U.orgOwner, OA, { name: "First" });
    await saveOrg(U.orgOwner, OA, { name: "Second" });
    const sql = "SELECT product_name FROM app.organization_branding WHERE organization_id = $1";
    expect(await t.rows(sql, [OA])).toEqual([{ product_name: "Second" }]);
  });

  it("writes one audit row for the organization that holds no product name or address", async () => {
    await saveOrg(U.orgOwner, OA, { name: "Audit Probe Name", address: "probe@acme.example.test" });
    const rows = await t.rows(
      `SELECT actor_ref, resource_id, metadata::text AS metadata FROM app.audit_logs
         WHERE action = 'branding.organization_saved' AND organization_id = $1 ORDER BY at DESC LIMIT 1`,
      [OA],
    );
    expect(rows).toEqual([{ actor_ref: U.orgOwner, resource_id: OA, metadata: "{}" }]);
  });
});

describe("the sender address and its verified time", () => {
  const verify = () =>
    t.admin((client) =>
      client.query(
        "UPDATE app.organization_branding SET sender_verified_at = now() WHERE organization_id = $1",
        [OA],
      ),
    );

  it("a new address starts unverified, the same address keeps the time, a changed one clears it", async () => {
    await saveOrg(U.orgOwner, OA, { address: "first@acme.example.test" });
    expect((await orgRow(OA))?.sender_verified_at).toBeNull();
    await verify();
    await saveOrg(U.orgOwner, OA, { address: "first@acme.example.test", name: "Renamed" });
    expect((await orgRow(OA))?.sender_verified_at).not.toBeNull();
    await saveOrg(U.orgOwner, OA, { address: "second@acme.example.test" });
    expect((await orgRow(OA))?.sender_verified_at).toBeNull();
  });

  it("removing the address clears the time", async () => {
    await saveOrg(U.orgOwner, OA, { address: "gone@acme.example.test" });
    await verify();
    await saveOrg(U.orgOwner, OA, { address: null, sender: null });
    expect(await orgRow(OA)).toMatchObject({ sender_address: null, sender_verified_at: null });
  });
});

describe("the workspace branding writer", () => {
  it.each([
    ["a workspace Owner", () => U.owner],
    ["a workspace Admin", () => U.admin],
    ["an organization Admin with no stored workspace role", () => U.orgAdmin],
  ])("%s saves, and the saved row is the workspace's", async (_who, user) => {
    expect((await saveWs(user(), WA)).error).toBeUndefined();
    const [row] = await t.rows("SELECT * FROM app.workspace_branding WHERE workspace_id = $1", [WA]);
    expect(row).toMatchObject({ workspace_id: WA, primary_light: "#0b5fd1", on_primary_dark: "#101010" });
  });

  it.each([
    ["an Editor", () => U.editor],
    ["an Approver", () => U.approver],
    ["a Viewer", () => U.viewer],
  ])("%s is too low", async (_who, user) => {
    expect((await saveWs(user(), WA)).error?.code).toBe("SH403");
  });

  it.each([
    ["a member of another organization", () => U.bOwner, WA],
    ["a person who belongs to nothing", () => U.outsider, WA],
    ["a workspace Owner of another workspace", () => U.owner, WB],
  ])("%s is refused", async (_who, user, ws) => {
    expect((await saveWs(user(), ws)).error?.code).toBe("42501");
  });

  it("a custom role that holds the branding code saves, and one that lacks it is too low", async () => {
    const [holds, lacks] = await t.admin(async (client) => [
      await plantHolderOf(client, WA, ["posts.view", "branding.manage"], "branding-holder"),
      await plantHolderOf(client, WA, ["posts.view", "library.view"], "branding-lacker"),
    ]);
    expect((await saveWs(holds?.id ?? "", WA)).error).toBeUndefined();
    expect((await saveWs(lacks?.id ?? "", WA)).error?.code).toBe("SH403");
  });

  it("writes one audit row for the workspace", async () => {
    await saveWs(U.admin, WA);
    const rows = await t.rows(
      `SELECT actor_ref, workspace_id FROM app.audit_logs
         WHERE action = 'branding.workspace_saved' AND workspace_id = $1 ORDER BY at DESC LIMIT 1`,
      [WA],
    );
    expect(rows).toEqual([{ actor_ref: U.admin, workspace_id: WA }]);
  });
});

const REFUSED_CODE = /^(23514|22023)$/;
// Bidirectional controls, built from their code points so the file holds no invisible character.
const [RLO, RLI, LRM] = [0x202e, 0x2067, 0x200e].map((point) => String.fromCodePoint(point));
const BAD_TEXT = [
  ["a carriage return", "Acme\rSocial"],
  ["a line feed", "Acme\nBcc: x@example.test"],
  ["a right-to-left override", `Acme${RLO}Social`],
  ["a right-to-left isolate", `Acme${RLI}Social`],
  ["a left-to-right mark", `Acme${LRM}Social`],
  ["a double quote", 'Acme "Social"'],
] as const;

describe("what a colour and a name may hold", () => {
  it.each(["blue", "#FFF", "#0B5FD1", "#0b5fd1ff", "#0b5fd1\n", "rgb(0,0,0)", ""])(
    "a primary colour of %j is refused",
    async (value) => {
      const colours = [value, "#ffffff", "#8ab4ff", "#101010"];
      expect((await saveOrg(U.orgOwner, OA, { colours })).error?.code).toMatch(REFUSED_CODE);
    },
  );

  it.each([...BAD_TEXT, ["only blanks", "   "], ["61 characters", "a".repeat(61)]] as const)(
    "a product name with %s is refused",
    async (_what, name) => {
      expect((await saveOrg(U.orgOwner, OA, { name })).error?.code).toMatch(REFUSED_CODE);
    },
  );
});

describe("what a sender may hold", () => {
  it.each(BAD_TEXT)("a sender name with %s is refused", async (_what, sender) => {
    expect((await saveOrg(U.orgOwner, OA, { sender })).error?.code).toMatch(REFUSED_CODE);
  });

  it.each([
    ["a line feed", "a@acme.example.test\nBcc: x@example.test"],
    ["a carriage return", "a@acme.example.test\r"],
    ["a quote", 'a"b@acme.example.test'],
    ["an angle bracket", "<a@acme.example.test>"],
    ["a space", "a b@acme.example.test"],
    ["no domain dot", "a@localhost"],
    ["two at signs", "a@b@acme.example.test"],
    ["no at sign", "acme.example.test"],
    ["a right-to-left override", `a${RLO}@acme.example.test`],
    ["more than 254 characters", `${"a".repeat(250)}@acme.example.test`],
  ])("an address with %s is refused", async (_what, address) => {
    expect((await saveOrg(U.orgOwner, OA, { address })).error?.code).toMatch(REFUSED_CODE);
  });
});

describe("the branding permission code", () => {
  it("is a code of the first tier that no Admin lacks", async () => {
    const [code] = await t.rows(
      "SELECT tier, owner_only FROM app.permission_codes WHERE code = 'branding.manage'",
    );
    expect(code).toEqual({ tier: 1, owner_only: false });
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["approver", false],
    ["viewer", false],
  ])("the built-in %s role holds it: %s", async (key, holds) => {
    const [role] = await t.rows(
      "SELECT 'branding.manage' = ANY (permissions) AS holds FROM app.roles WHERE workspace_id IS NULL AND key = $1",
      [key],
    );
    expect(role?.holds).toBe(holds);
  });
});
