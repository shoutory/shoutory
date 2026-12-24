import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantClient } from "../support/clients-seed.js";
import {
  brokenAuditRows,
  fingerprint,
  GRACE_DAYS,
  jobAs,
  later,
  ledgerRowsOf,
  plantDecisions,
  plantOperationOf,
  plantScene,
  readCatalog,
  type Scene,
  SQL,
  seatIn,
  subjectHmac,
  untilPurged,
} from "../support/erasure-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

const t = approvalDb();

const requestDeletion = (s: Scene, who: string, typed = s.name) =>
  t.exec(seatIn(s, who), SQL.requestDeletion, [s.ws, typed, new Date(), requestId(), IP, subjectHmac(s.ws)]);
const purge = (ws: string, now: Date) =>
  untilPurged(() => t.exec(jobAs("purge"), SQL.purge, [ws, now], "worker"));
const purgeOrg = (org: string) =>
  untilPurged(() => t.exec(jobAs("purge"), SQL.purgeOrg, [org, later(GRACE_DAYS + 1)], "worker"));
const afterGrace = () => later(GRACE_DAYS + 1);

// How many rows of the workspace each of the tables still holds; a table with none is left out.
async function rowsLeft(client: Client, tables: string[], ws: string): Promise<Record<string, number>> {
  const found: Record<string, number> = {};
  for (const table of tables) {
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM app.${table} WHERE workspace_id = $1`,
      [ws],
    );
    if (rows[0]?.n) found[table] = rows[0].n;
  }
  return found;
}

describe("a workspace deletion needs the Owner, the typed name and a 30-day grace", () => {
  it.each([
    ["an Admin", (s: Scene) => requestDeletion(s, s.admin)],
    ["an Editor", (s: Scene) => requestDeletion(s, s.editor)],
    [
      "the Owner with the name of another workspace",
      (s: Scene) => requestDeletion(s, s.owner, "another name"),
    ],
    [
      "the Owner with the name in other letter case",
      (s: Scene) => requestDeletion(s, s.owner, s.name.toUpperCase()),
    ],
  ])("%s does not start it", async (who, run) => {
    const s = await t.admin((client) => plantScene(client, "delete-refused"));
    const answer = await run(s);
    expect(answer.error?.code, who).toMatch(/^(SH403|22023)$/);
    const row = await t.rows("SELECT deletion_requested_at FROM app.workspaces WHERE id = $1", [s.ws]);
    expect(row).toEqual([{ deletion_requested_at: null }]);
  });

  it("the Owner starts it, the purge refuses before the grace ends, and a restore within it keeps everything", async () => {
    const s = await t.admin((client) => plantScene(client, "delete-restore"));
    expect((await requestDeletion(s, s.owner)).error).toBeUndefined();
    expect((await purge(s.ws, later(GRACE_DAYS - 1))).rows[0]?.outcome).toBe("not_due");
    const restored = await t.exec(seatIn(s, s.owner), SQL.restore, [s.ws, new Date(), requestId(), IP]);
    expect(restored.error).toBeUndefined();
    const row = await t.rows("SELECT deletion_requested_at FROM app.workspaces WHERE id = $1", [s.ws]);
    expect(row).toEqual([{ deletion_requested_at: null }]);
    expect((await purge(s.ws, afterGrace())).rows[0]?.outcome).toBe("not_due");
  });

  it("an Admin cannot restore it and a restore after the grace is refused", async () => {
    const s = await t.admin((client) => plantScene(client, "delete-restore-late"));
    await requestDeletion(s, s.owner);
    const byAdmin = await t.exec(seatIn(s, s.admin), SQL.restore, [s.ws, new Date(), requestId(), IP]);
    expect(byAdmin.error?.code).toBe("SH403");
    const late = await t.exec(seatIn(s, s.owner), SQL.restore, [s.ws, afterGrace(), requestId(), IP]);
    expect(late.error).toBeDefined();
  });
});

describe("a purge removes the workspace's own rows and salt and nothing of another workspace", () => {
  it("leaves every row, salt and audit entry of the other workspace byte-identical and removes every purged row of this one", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-a"));
    const b = await t.admin((client) => plantScene(client, "purge-b"));
    await t.admin((client) => plantDecisions(client, a));
    await t.admin((client) => plantDecisions(client, b));
    const catalog = (await t.admin(readCatalog)).filter((row) => row.scope === "workspace");
    const purged = catalog.filter((row) => row.purged).map((row) => row.table_name);
    expect(purged).toEqual(
      expect.arrayContaining(["channels", "posts", "portal_contacts", "workspace_key_salts"]),
    );
    const tables = purged.filter((name) => name !== "workspaces");
    const beforeB = await t.admin((client) => fingerprint(client, tables, "workspace_id", b.ws));
    const auditA = await t.admin((client) => ledgerRowsOf(client, a.ws));
    const auditB = await t.admin((client) => ledgerRowsOf(client, b.ws));
    await requestDeletion(a, a.owner);
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");

    expect(await t.admin((client) => rowsLeft(client, tables, a.ws))).toEqual({});
    expect(await t.rows("SELECT id FROM app.workspaces WHERE id = $1", [a.ws])).toEqual([]);
    expect(await t.admin((client) => fingerprint(client, tables, "workspace_id", b.ws))).toEqual(beforeB);
    expect(
      await t.rows("SELECT workspace_id FROM app.workspace_key_salts WHERE workspace_id = $1", [b.ws]),
    ).toHaveLength(1);
    expect(await t.admin((client) => ledgerRowsOf(client, b.ws))).toEqual(auditB);
    expect((await t.admin((client) => ledgerRowsOf(client, a.ws))).audit.startsWith(auditA.audit)).toBe(true);
  });
});

describe("a purge records that it ran on its deletion request", () => {
  const requestsOf = (id: string) =>
    t.rows("SELECT state, ended_at IS NOT NULL AS ended FROM app.erasure_requests WHERE subject_id = $1", [
      id,
    ]);

  it("marks a workspace's request purged and leaves it as the record", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-record"));
    await requestDeletion(a, a.owner);
    expect(await requestsOf(a.ws)).toEqual([{ state: "grace", ended: false }]);
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    expect(await requestsOf(a.ws)).toEqual([{ state: "purged", ended: true }]);
    // The ledger entry names the workspace by the digest the request carried, so a restore can match it.
    expect(
      await t.rows("SELECT kind FROM app.erasure_ledger WHERE subject_hmac = $1", [subjectHmac(a.ws)]),
    ).toEqual([{ kind: "workspace" }]);
  });

  it("marks an organization's request purged, so none is left in its grace", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-record-org"));
    const owner = (
      await t.rows(
        "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
        [a.org],
      )
    )[0]?.user_id as string;
    const name = (await t.rows("SELECT name FROM app.organizations WHERE id = $1", [a.org]))[0]
      ?.name as string;
    await t.exec(
      { principalKind: "user" as const, principalId: owner, organizationId: a.org },
      SQL.requestOrgDeletion,
      [a.org, name, new Date(), requestId(), IP, subjectHmac(a.org)],
    );
    await purgeOrg(a.org);
    expect(await requestsOf(a.org)).toEqual([{ state: "purged", ended: true }]);
  });
});

describe("a purge keeps the audit log", () => {
  it("keeps the purged workspace's audit rows and their chain, which audit retention alone ends", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-audit"));
    await t.admin((client) => plantDecisions(client, a));
    const before = await t.admin((client) => ledgerRowsOf(client, a.ws));
    await requestDeletion(a, a.owner);
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    const after = await t.admin((client) => ledgerRowsOf(client, a.ws));
    expect(before.audit.length).toBeGreaterThan(0);
    expect(after.audit.startsWith(before.audit)).toBe(true);
    expect(await t.admin((client) => brokenAuditRows(client, a.ws))).toEqual([]);
  });
});

describe("a purge waits for an operation that may have had an effect", () => {
  it("answers waiting while one is in flight, ends the effect-free ones as cancelled, and purges once it ended", async () => {
    const s = await t.admin((client) => plantScene(client, "purge-waits"));
    const flying = await t.admin((client) =>
      plantOperationOf(client, s, { state: "dispatching", effect: "possible" }),
    );
    const idle = await t.admin((client) => plantOperationOf(client, s, { state: "pending", effect: "none" }));
    await requestDeletion(s, s.owner);

    expect((await purge(s.ws, afterGrace())).rows[0]?.outcome).toBe("waiting");
    const held = await t.rows("SELECT id, state, reason_code FROM app.operations WHERE id = ANY ($1)", [
      [flying, idle],
    ]);
    expect(held.find((row) => row.id === flying)?.state).toBe("dispatching");
    expect(held.find((row) => row.id === idle)).toMatchObject({
      state: "cancelled",
      reason_code: "workspace_deleted",
    });
    expect(await t.rows("SELECT id FROM app.workspaces WHERE id = $1", [s.ws])).toHaveLength(1);

    await t.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.operations SET state = 'failed', reason_code = NULL WHERE id = $1", [
        flying,
      ]);
      await client.query("COMMIT");
    });
    expect((await purge(s.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    expect(await t.rows("SELECT id FROM app.operations WHERE workspace_id = $1", [s.ws])).toEqual([]);
  });
});

describe("purging the same workspace from two sessions", () => {
  it("purges once: the first answers purged, the second waits for the workspace row and answers gone", async () => {
    const s = await t.admin((client) => plantScene(client, "purge-twice"));
    await requestDeletion(s, s.owner);
    const now = afterGrace();
    const answers: Record<number, unknown> = {};
    const result = await holdThenRace(
      t.rows,
      await openTx(t.pool("worker"), jobAs("purge")),
      await openTx(t.pool("worker"), jobAs("purge")),
      async (client, n) => {
        answers[n] = (await untilPurged(() => client.query(SQL.purge, [s.ws, now]))).rows[0]?.outcome;
      },
    );
    expect(result.secondError).toBeUndefined();
    expect(answers).toEqual({ 1: "purged", 2: "gone" });
    expect(
      await t.rows("SELECT kind FROM app.erasure_ledger WHERE subject_hmac = $1", [subjectHmac(s.ws)]),
    ).toEqual([{ kind: "workspace" }]);
  });
});

const orgNameOf = async (org: string) =>
  (await t.rows("SELECT name FROM app.organizations WHERE id = $1", [org]))[0]?.name as string;
const orgOwnerOf = async (org: string) =>
  (
    await t.rows(
      "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
      [org],
    )
  )[0]?.user_id as string;
const askOrgDeletion = (org: string, who: string, typed: string) =>
  t.exec({ principalKind: "user" as const, principalId: who, organizationId: org }, SQL.requestOrgDeletion, [
    org,
    typed,
    new Date(),
    requestId(),
    IP,
    subjectHmac(org),
  ]);

describe("an organization purge removes its workspaces, then itself, and nothing of another organization", () => {
  it("purges the workspaces, then the organization rows and salt, and leaves another organization byte-identical", async () => {
    const a = await t.admin((client) => plantScene(client, "org-purge-a"));
    const second = await t.admin((client) => plantClient(client, a.org, "org-purge-second"));
    const b = await t.admin((client) => plantScene(client, "org-purge-b"));
    const owner = await orgOwnerOf(a.org);
    const catalog = await t.admin(readCatalog);
    const orgTables = catalog
      .filter((row) => row.scope === "organization" && row.purged)
      .map((row) => row.table_name);
    const beforeB = await t.admin((client) => fingerprint(client, orgTables, "organization_id", b.org));

    expect((await askOrgDeletion(a.org, owner, "another name")).error?.code).toBe("22023");
    expect((await askOrgDeletion(a.org, owner, await orgNameOf(a.org))).error).toBeUndefined();
    expect((await purgeOrg(a.org)).rows[0]?.outcome).toBe("purged");

    expect(await t.rows("SELECT id FROM app.workspaces WHERE id = ANY ($1)", [[a.ws, second]])).toEqual([]);
    expect(await t.rows("SELECT id FROM app.organizations WHERE id = $1", [a.org])).toEqual([]);
    expect(
      await t.rows("SELECT organization_id FROM app.organization_key_salts WHERE organization_id = $1", [
        a.org,
      ]),
    ).toEqual([]);
    expect(await t.admin((client) => fingerprint(client, orgTables, "organization_id", b.org))).toEqual(
      beforeB,
    );
    expect(
      await t.rows("SELECT workspace_id FROM app.workspace_key_salts WHERE workspace_id = $1", [b.ws]),
    ).toHaveLength(1);
  });
});

describe("a purge removes the flag overrides of its own scope and no other", () => {
  it("drops the workspace override with the workspace and the organization override with the organization", async () => {
    const a = await t.admin((client) => plantScene(client, "flag-a"));
    const b = await t.admin((client) => plantScene(client, "flag-b"));
    const flag = `purge-flag-${a.ws.slice(0, 8)}`;
    await t.admin(async (client) => {
      await client.query(
        "INSERT INTO app.feature_flags (key, description, owner, remove_by) VALUES ($1, 'purge test', 'tests', '2099-01-01')",
        [flag],
      );
      for (const [scope, id] of [
        ["workspace", a.ws],
        ["workspace", b.ws],
        ["organization", a.org],
        ["organization", b.org],
        ["instance", null],
      ] as const) {
        await client.query(
          'INSERT INTO app.feature_flag_overrides (flag_key, scope, scope_id, "on") VALUES ($1, $2, $3, true)',
          [flag, scope, id],
        );
      }
    });
    const left = async () =>
      (
        await t.rows(
          "SELECT scope, scope_id FROM app.feature_flag_overrides WHERE flag_key = $1 ORDER BY scope, scope_id",
          [flag],
        )
      ).map((row) => `${row.scope}:${row.scope_id ?? "-"}`);
    const key = (scope: string, id: string | null) => `${scope}:${id ?? "-"}`;

    await requestDeletion(a, a.owner);
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    expect(await left()).toEqual(
      [
        key("instance", null),
        key("organization", a.org),
        key("organization", b.org),
        key("workspace", b.ws),
      ].sort(),
    );

    const owner = await orgOwnerOf(a.org);
    await askOrgDeletion(a.org, owner, await orgNameOf(a.org));
    expect((await purgeOrg(a.org)).rows[0]?.outcome).toBe("purged");
    expect(await left()).toEqual(
      [key("instance", null), key("organization", b.org), key("workspace", b.ws)].sort(),
    );
  });
});

describe("a workspace of an organization in its deletion", () => {
  it("cannot be restored alone, even by its Owner", async () => {
    const a = await t.admin((client) => plantScene(client, "org-restore-ws"));
    const owner = await orgOwnerOf(a.org);
    expect((await askOrgDeletion(a.org, owner, await orgNameOf(a.org))).error).toBeUndefined();
    const alone = await t.exec(seatIn(a, a.owner), SQL.restore, [a.ws, new Date(), requestId(), IP]);
    expect([alone.error?.code, alone.error?.message]).toEqual([
      "SH409",
      "restore_workspace: organization_in_deletion",
    ]);
    expect(
      (await t.rows("SELECT deletion_requested_at FROM app.workspaces WHERE id = $1", [a.ws]))[0]
        ?.deletion_requested_at,
    ).toBeInstanceOf(Date);
  });

  it("holds the organization purge when a workspace is not due, instead of deleting it", async () => {
    const a = await t.admin((client) => plantScene(client, "org-purge-notdue"));
    const owner = await orgOwnerOf(a.org);
    await askOrgDeletion(a.org, owner, await orgNameOf(a.org));
    const late = await t.admin((client) => plantClient(client, a.org, "org-purge-notdue-late"));
    expect((await purgeOrg(a.org)).rows[0]?.outcome).toBe("waiting");
    expect(await t.rows("SELECT id FROM app.workspaces WHERE id = $1", [late])).toHaveLength(1);
    expect(await t.rows("SELECT id FROM app.organizations WHERE id = $1", [a.org])).toHaveLength(1);
  });
});

describe("an organization deletion is for its Owner only", () => {
  it("an organization Admin and a workspace Owner cannot start it", async () => {
    const a = await t.admin((client) => plantScene(client, "org-deny"));
    const name = await orgNameOf(a.org);
    for (const who of [a.owner, a.admin]) {
      expect((await askOrgDeletion(a.org, who, name)).error?.code).toBe("42501");
    }
  });

  it("tells only its Owner whether it is in its grace", async () => {
    const a = await t.admin((client) => plantScene(client, "org-state"));
    const ask = (who: string) =>
      t.exec(
        { principalKind: "user" as const, principalId: who, organizationId: a.org },
        SQL.orgDeletionState,
        [a.org],
      );
    const owner = await orgOwnerOf(a.org);
    expect((await ask(owner)).rows[0]?.requested).toBeNull();
    for (const who of [a.owner, a.admin]) expect((await ask(who)).error?.code).toBe("42501");
    await askOrgDeletion(a.org, owner, await orgNameOf(a.org));
    expect((await ask(owner)).rows[0]?.requested).toBeInstanceOf(Date);
  });
});
