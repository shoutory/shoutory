import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { withScope } from "../../src/context/with-scope.js";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace } from "../support/approval-seed.js";
import { plantHolder, plantRole, plantUser } from "../support/custom-roles-seed.js";
import { asUser, OA, U, WB } from "../support/members-seed.js";
import { openTx } from "../support/race.js";

const t = approvalDb();

// The earlier, per-row answer, kept here as the oracle: one correlated pass per workspace over every source row. It runs as the
// superuser, so it is the truth about the tables and never depends on the definer under test.
const ORACLE = `
  WITH src AS (
    SELECT m.workspace_id AS wid, w.organization_id AS org, ro.key AS rkey, ro.name AS rname,
           ro.permissions AS perms, false AS implicit
      FROM app.workspace_members AS m
      JOIN app.workspaces AS w ON w.id = m.workspace_id
      JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.user_id = $1 AND m.status = 'active'
    UNION ALL
    SELECT w.id, w.organization_id, 'admin', 'Admin', app.admin_codes(), true
      FROM app.organization_members AS om
      JOIN app.workspaces AS w ON w.organization_id = om.organization_id
      WHERE om.user_id = $1 AND om.org_role IN ('owner', 'admin')
  )
  SELECT g.wid AS workspace_id, g.org AS organization_id, g.rkey AS role_key, g.rname AS role_name,
         coalesce((SELECT array_agg(DISTINCT u.code ORDER BY u.code) FROM src AS x
            CROSS JOIN LATERAL unnest(x.perms) AS u (code) WHERE x.wid = g.wid), ARRAY[]::text[]) AS permissions
  FROM (SELECT s.wid, s.org,
               (array_agg(s.rkey ORDER BY cardinality(s.perms) DESC, s.implicit))[1] AS rkey,
               (array_agg(s.rname ORDER BY cardinality(s.perms) DESC, s.implicit))[1] AS rname
          FROM src AS s GROUP BY s.wid, s.org) AS g
  ORDER BY g.wid`;

const SET_ROWS =
  "SELECT workspace_id, organization_id, role_key, role_name, permissions FROM app.resolve_workspace_access() ORDER BY workspace_id";
const ONE_ROWS =
  "SELECT workspace_id, organization_id, role_key, role_name, permissions FROM app.resolve_workspace_access_one($1::uuid)";
const WORKSPACE_ROWS = `
  SELECT w.id AS workspace_id, w.organization_id, w.name, w.slug, r.role_key, w.archived_at, w.avatar,
         o.type AS organization_type, r.role_name, r.permissions,
         EXISTS (SELECT 1 FROM app.workspace_members AS m
             WHERE m.workspace_id = w.id AND m.user_id = $1 AND m.needs_approval)
           AND NOT app.admin_codes() <@ r.permissions AS needs_approval,
         w.restore_hold_at
    FROM (${ORACLE}) AS r
    JOIN app.workspaces AS w ON w.id = r.workspace_id
    JOIN app.organizations AS o ON o.id = w.organization_id
    ORDER BY w.id LIMIT 100`;

interface Scene {
  w1: string;
  w2: string;
  archived: string;
  deleting: string;
  foreign: string;
  users: [string, string][];
}

async function member(admin: Client, ws: string, user: string, role: string, status = "active") {
  await admin.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id, status)
     VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = $3), $4)`,
    [ws, user, role, status],
  );
}

async function orgRole(admin: Client, user: string, role: string) {
  await admin.query(
    "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, $3)",
    [OA, user, role],
  );
}

// Every shape the answer depends on: each built-in role, a custom role (alone, with the implicit Admin, and tied with
// it), a suspended row beside and without an implicit one, a removed member, the four organization roles with no row,
// an archived and a deleting workspace, an archived custom role and an Owner of another organization.
async function plant(admin: Client): Promise<Scene> {
  const w1 = await freshWorkspace(admin);
  const w2 = await freshWorkspace(admin);
  const archived = await freshWorkspace(admin);
  const deleting = await freshWorkspace(admin);
  await admin.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [archived]);
  await admin.query(
    "UPDATE app.workspaces SET archived_at = now(), deletion_requested_at = now() WHERE id = $1",
    [deleting],
  );
  const user = async (label: string) => (await plantUser(admin, label)).id;
  const custom = await plantRole(admin, w1, ["posts.view", "library.view"]);
  const customHolder = await plantHolder(admin, w1, custom.key, "custom");
  const small = await plantRole(admin, w2, ["posts.view"]);
  const withAdmin = await user("custom-and-admin");
  await orgRole(admin, withAdmin, "admin");
  await member(admin, w2, withAdmin, "viewer");
  await admin.query(
    "UPDATE app.workspace_members SET role_id = $3 WHERE workspace_id = $1 AND user_id = $2",
    [w2, withAdmin, small.id],
  );
  const tie = await user("tie");
  await orgRole(admin, tie, "admin");
  const tied = await plantRole(admin, w2, ["posts.view"]);
  await admin.query("UPDATE app.roles SET permissions = app.admin_codes() WHERE id = $1", [tied.id]);
  await admin.query(
    "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
    [w2, tie, tied.id],
  );
  const empty = await plantEmptyHolder(admin, w1);
  const users = await people(admin, w1, w2, [customHolder.id, withAdmin, tie, empty]);
  return { w1, w2, archived, deleting, foreign: WB, users };
}

// The table guard refuses an empty list, so the row is written with the trigger off, as a role stored before the
// guard existed would be.
async function plantEmptyHolder(admin: Client, ws: string): Promise<string> {
  const holder = await plantUser(admin, "empty-role");
  const key = `custom_${randomUUID().replaceAll("-", "").slice(-25)}`;
  const role = randomUUID();
  await admin.query("SET session_replication_role = replica");
  try {
    await admin.query(
      "INSERT INTO app.roles (id, workspace_id, key, name, permissions) VALUES ($1, $2, $3, 'no codes', '{}')",
      [role, ws, key],
    );
  } finally {
    await admin.query("RESET session_replication_role");
  }
  await admin.query(
    "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
    [ws, holder.id, role],
  );
  return holder.id;
}

async function markedMembers(admin: Client, ws: string): Promise<[string, string][]> {
  const editor = (await plantUser(admin, "marked-editor")).id;
  await member(admin, ws, editor, "editor");
  const ignored = (await plantUser(admin, "marked-admin")).id;
  await member(admin, ws, ignored, "admin");
  await admin.query(
    "UPDATE app.workspace_members SET needs_approval = true WHERE user_id = ANY ($1::uuid[])",
    [[editor, ignored]],
  );
  return [
    ["marked editor", editor],
    ["marked admin, whose mark is ignored", ignored],
  ];
}

async function people(
  admin: Client,
  w1: string,
  w2: string,
  [customHolder, withAdmin, tie, empty]: [string, string, string, string],
): Promise<[string, string][]> {
  const user = async (label: string) => (await plantUser(admin, label)).id;
  const suspendedBeside = await user("suspended-beside");
  await orgRole(admin, suspendedBeside, "admin");
  await member(admin, w1, suspendedBeside, "editor", "suspended");
  const suspendedOnly = await user("suspended-only");
  await member(admin, w1, suspendedOnly, "editor", "suspended");
  const removed = await user("removed");
  await member(admin, w1, removed, "editor");
  await admin.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
    w1,
    removed,
  ]);
  const orgMember = await user("org-member");
  await orgRole(admin, orgMember, "member");
  const billing = await user("org-billing");
  await orgRole(admin, billing, "billing");
  const archivedRole = await plantRole(admin, w2, ["posts.view", "library.view"]);
  const archivedHolder = await plantHolder(admin, w2, archivedRole.key, "archived-role");
  await admin.query("UPDATE app.roles SET archived_at = now() WHERE id = $1", [archivedRole.id]);
  return [
    ...(await markedMembers(admin, w1)),
    ["owner", U.owner],
    ["admin", U.admin],
    ["editor", U.editor],
    ["approver", U.approver],
    ["viewer", U.viewer],
    ["stored viewer and implicit admin", U.viewerOrgAdmin],
    ["organization admin without a row", U.orgAdmin],
    ["organization owner without a row", U.orgOwner],
    ["organization member without a row", orgMember],
    ["organization billing without a row", billing],
    ["owner of another organization", U.bOwner],
    ["a person with no access", U.outsider],
    ["custom role", customHolder],
    ["custom role and implicit admin", withAdmin],
    ["custom role tied with the implicit admin", tie],
    ["custom role with no codes", empty],
    ["suspended row beside the implicit admin", suspendedBeside],
    ["suspended row only", suspendedOnly],
    ["removed member", removed],
    ["holder of an archived custom role", archivedHolder.id],
  ];
}

let scene: Scene;
const seeded = async (): Promise<Scene> => {
  scene ??= await t.admin(plant);
  return scene;
};

const oracleOf = async (user: string) => (await t.admin((a) => a.query(ORACLE, [user]))).rows;
const asked = async (user: string, sql: string, params: unknown[] = []) => {
  const answer = await t.exec(asUser(user), sql, params);
  expect(answer.error).toBeUndefined();
  return answer.rows;
};

describe("the set of workspaces a person reaches", () => {
  it("is the oracle's answer for every shape of access", async () => {
    const found = await seeded();
    for (const [title, user] of found.users) {
      expect({ title, rows: await asked(user, SET_ROWS) }).toEqual({ title, rows: await oracleOf(user) });
    }
    expect((await oracleOf(U.orgAdmin)).length).toBeGreaterThan(3);
  });

  it("gives the union of the codes and keeps the stored row on a tie", async () => {
    const found = await seeded();
    const tied = found.users.find(([title]) => title.startsWith("custom role tied"))?.[1] ?? "";
    const both = found.users.find(([title]) => title === "custom role and implicit admin")?.[1] ?? "";
    const tieRow = (await asked(tied, SET_ROWS)).find((row) => row.workspace_id === found.w2);
    const bothRow = (await asked(both, SET_ROWS)).find((row) => row.workspace_id === found.w2);
    expect(tieRow?.role_key).toMatch(/^custom_/);
    expect(bothRow?.role_key).toBe("admin");
    expect(bothRow?.permissions).toContain("channels.manage");
  });
});

describe("resolve_workspace_access_one", () => {
  it("equals the set row for every workspace the person reaches", async () => {
    const found = await seeded();
    const all = [found.w1, found.w2, found.archived, found.deleting, found.foreign];
    let compared = 0;
    for (const [title, user] of found.users) {
      for (const row of await oracleOf(user)) {
        if (!all.includes(String(row.workspace_id))) continue;
        compared += 1;
        expect({ title, rows: await asked(user, ONE_ROWS, [row.workspace_id]) }).toEqual({
          title,
          rows: [row],
        });
      }
    }
    expect(compared).toBeGreaterThan(30);
  });

  it("returns no row for a workspace the person does not reach, like an unknown id", async () => {
    const found = await seeded();
    const all = [found.w1, found.w2, found.archived, found.deleting, found.foreign, randomUUID()];
    for (const [title, user] of found.users) {
      const reached = new Set((await oracleOf(user)).map((row) => row.workspace_id));
      for (const ws of all.filter((id) => !reached.has(id))) {
        expect({ title, ws, rows: await asked(user, ONE_ROWS, [ws]) }).toEqual({ title, ws, rows: [] });
      }
    }
  });

  it("answers the lifecycle of the workspace in workspace_state, and no row to a non-member of an archived one", async () => {
    const found = await seeded();
    const state = (user: string, ws: string) =>
      asked(user, "SELECT workspace_state FROM app.resolve_workspace_access_one($1::uuid)", [ws]);
    expect({
      active: await state(U.orgAdmin, found.w1),
      archived: await state(U.orgAdmin, found.archived),
      deleting: await state(U.orgAdmin, found.deleting),
      outsider: await state(U.outsider, found.archived),
    }).toEqual({
      active: [{ workspace_state: "active" }],
      archived: [{ workspace_state: "archived" }],
      deleting: [{ workspace_state: "deletion_pending" }],
      outsider: [],
    });
  });
});

describe("resolve_workspace_access_one refusals and grants", () => {
  it.each([
    [
      "a service principal of another kind",
      { principalKind: "service", serviceKind: "agent_runner", principalId: randomUUID() },
    ],
    ["a job principal", { principalKind: "job", principalId: randomUUID(), jobPurpose: "x" }],
    ["a portal principal", { principalKind: "portal", portalGrantId: randomUUID() }],
    ["no principal", {}],
    ["a user kind with no id", { principalKind: "user" }],
  ] as [string, TenantCtx][])("refuses %s with 42501", async (_who, ctx) => {
    const found = await seeded();
    const answer = await t.exec(ctx, ONE_ROWS, [found.w1]);
    expect(answer.error?.code).toBe("42501");
  });

  it("answers nothing more to a caller whose context forges a reach", async () => {
    const found = await seeded();
    const suspended = found.users.find(([title]) => title === "suspended row only")?.[1] ?? "";
    const forged: TenantCtx = {
      ...asUser(suspended),
      organizationId: OA,
      workspaceIds: [found.w1],
      writeWorkspaceId: found.w1,
    };
    const answer = await t.exec(forged, ONE_ROWS, [found.w1]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows).toEqual([]);
  });

  it("is executable by the app role alone", async () => {
    const [grants] = await t.rows(
      `SELECT p.proacl IS NOT NULL AS restricted,
              NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) AS a WHERE a.grantee = 0) AS no_public,
              has_function_privilege('shoutory_app', p.oid, 'EXECUTE') AS app,
              has_function_privilege('shoutory_worker', p.oid, 'EXECUTE') AS worker
         FROM pg_proc AS p WHERE p.oid = 'app.resolve_workspace_access_one(uuid)'::regprocedure`,
    );
    expect(grants).toEqual({ restricted: true, no_public: true, app: true, worker: false });
  });

  it.each([
    ["a reached workspace", "w1"],
    ["a workspace it does not reach", "foreign"],
  ] as const)("leaves the job purpose as it found it for %s", async (_title, which) => {
    const found = await seeded();
    const client = await openTx(t.pool("app"), asUser(U.viewer));
    try {
      await client.query(ONE_ROWS, [found[which]]);
      const purpose = (
        await client.query("SELECT coalesce(current_setting('app.job_purpose', true), '') AS p")
      ).rows[0];
      expect(purpose?.p).toBe("");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("the workspace list", () => {
  it("has the columns the oracle's list has for every shape of access", async () => {
    const found = await seeded();
    for (const [title, user] of found.users) {
      const old = (await t.admin((a) => a.query(WORKSPACE_ROWS, [user]))).rows;
      const list = await asked(user, "SELECT * FROM app.my_workspaces(100, NULL)");
      expect({ title, rows: list }).toEqual({ title, rows: old });
    }
    const marked = found.users.find(([title]) => title === "marked editor")?.[1] ?? "";
    expect((await asked(marked, "SELECT needs_approval FROM app.my_workspaces(100, NULL)"))[0]).toEqual({
      needs_approval: true,
    });
  });
});

describe("a person who reaches more than 500 workspaces", () => {
  it("can still open one workspace by its id", async () => {
    const big = randomUUID();
    const org = randomUUID();
    const owner = await t.admin(async (admin) => {
      const person = await plantUser(admin, "big-viewer");
      const holder = await plantUser(admin, "big-owner");
      await admin.query(
        "INSERT INTO app.organizations (id, name, slug, type) VALUES ($1::uuid, 'big-500', 'big-500', 'team')",
        [org],
      );
      await admin.query(
        `WITH w AS (INSERT INTO app.workspaces (organization_id, name, slug)
                    SELECT $1::uuid, 'w-' || g.n, 'w-' || g.n FROM generate_series(1, 501) AS g (n) RETURNING id)
         INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
           SELECT w.id, m.u::uuid, r.id FROM w CROSS JOIN (VALUES ($2, 'viewer'), ($3, 'owner')) AS m (u, k)
             JOIN app.roles r ON r.key = m.k AND r.workspace_id IS NULL`,
        [org, person.id, holder.id],
      );
      return person.id;
    });
    const target = String(
      (await t.rows("SELECT id FROM app.workspaces WHERE organization_id = $1 LIMIT 1", [org]))[0]?.id,
    );
    const opened = await withScope(t.pool("app"), owner, { target, write: false }, async () => big);
    expect(opened).toEqual({ ok: true, value: big });
  });
});
