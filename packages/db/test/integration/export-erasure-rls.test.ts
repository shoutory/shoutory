import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { jobAs, plantScene, type Scene, SQL, seatIn } from "../support/erasure-seed.js";

const t = approvalDb();
let a: Scene;
let b: Scene;
beforeAll(async () => {
  a = await t.admin((client) => plantScene(client, "rls-a"));
  b = await t.admin((client) => plantScene(client, "rls-b"));
});

const TABLES = ["data_export_jobs", "erasure_requests", "erasure_ledger"] as const;

describe("the export, erasure request and ledger tables", () => {
  it.each(TABLES)("%s has row security enabled and forced", async (table) => {
    const found = await t.rows(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ('app.' || $1)::regclass",
      [table],
    );
    expect(found).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it.each(TABLES.flatMap((table) => ["INSERT", "UPDATE", "DELETE"].map((verb) => [table, verb] as const)))(
    "%s refuses a direct %s from the app and worker roles (definers only)",
    async (table, verb) => {
      const sql =
        verb === "INSERT"
          ? `INSERT INTO app.${table} DEFAULT VALUES`
          : verb === "UPDATE"
            ? `UPDATE app.${table} SET id = id`
            : `DELETE FROM app.${table}`;
      const asApp = await t.exec(seatIn(a, a.owner), sql);
      const asWorker = await t.exec(jobAs("maintenance"), sql, [], "worker");
      expect([asApp.error?.code, asWorker.error?.code]).toEqual(["42501", "42501"]);
    },
  );

  it.each(["erasure_requests", "erasure_ledger"])(
    "%s is not readable by a member, an owner or a job",
    async (table) => {
      const asMember = await t.exec(seatIn(a, a.owner), `SELECT 1 FROM app.${table}`);
      const asJob = await t.exec(jobAs("maintenance"), `SELECT 1 FROM app.${table}`, [], "worker");
      expect([asMember.error?.code, asJob.error?.code]).toEqual(["42501", "42501"]);
    },
  );

  it("a workspace's export rows are read by its members and by no member of another workspace", async () => {
    const asked = await t.exec(seatIn(a, a.owner), SQL.requestExport, [a.ws, new Date(), requestId(), IP]);
    expect(asked.error).toBeUndefined();
    const mine = await t.exec(seatIn(a, a.owner), "SELECT id FROM app.data_export_jobs");
    const theirs = await t.exec(seatIn(b, b.owner), "SELECT id FROM app.data_export_jobs");
    expect(mine.rows.map((row) => row.id)).toContain(asked.rows[0]?.id);
    expect(theirs.rows.map((row) => row.id)).not.toContain(asked.rows[0]?.id);
  });
});

const ID = () => randomUUID();
const WORKER_ONLY: [string, string, unknown[]][] = [
  ["workspace_export_claim", SQL.claimExport, [ID(), ID(), new Date(), 600]],
  ["workspace_export_page", SQL.exportPage, [ID(), ID(), "posts", null, 10]],
  ["apply_erasure", SQL.applyErasure, [ID(), new Date()]],
  ["purge_workspace", SQL.purge, [ID(), new Date()]],
  ["purge_organization", SQL.purgeOrg, [ID(), new Date()]],
];
const USER_ONLY: [string, string, unknown[]][] = [
  ["request_workspace_export", SQL.requestExport, [ID(), new Date(), "req-1", IP]],
  ["request_user_export", SQL.requestUserExport, [new Date(), "req-1", IP]],
  ["request_workspace_deletion", SQL.requestDeletion, [ID(), "name", new Date(), "req-1", IP, IP]],
  ["restore_workspace", SQL.restore, [ID(), new Date(), "req-1", IP]],
  ["request_organization_deletion", SQL.requestOrgDeletion, [ID(), "name", new Date(), "req-1", IP, IP]],
  ["request_erasure", SQL.requestErasure, ["user", ID(), null, "req-1", IP, IP]],
];

describe("each definer refuses a caller outside its own kind", () => {
  it.each(WORKER_ONLY)("%s is refused to a signed-in user, even an Owner", async (_name, sql, params) => {
    const answer = await t.exec(seatIn(a, a.owner), sql, params);
    expect(answer.error?.code).toBe("42501");
  });

  it.each(USER_ONLY)("%s is refused to a job and to no principal at all", async (_name, sql, params) => {
    const asJob = await t.exec(jobAs("purge"), sql, params, "worker");
    const asNobody = await t.exec(null, sql, params);
    expect([asJob.error?.code, asNobody.error?.code]).toEqual(["42501", "42501"]);
  });

  it.each([...WORKER_ONLY, ...USER_ONLY].map(([name]) => [name]))(
    "%s is not executable by PUBLIC",
    async (name) => {
      const found = await t.rows(
        `SELECT has_function_privilege('public', p.oid, 'EXECUTE') AS open, p.prosecdef AS definer,
              pg_get_userbyid(p.proowner) AS owner, p.proconfig::text AS config
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app' AND p.proname = $1`,
        [name],
      );
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ open: false, definer: true, owner: "shoutory_definer" });
      expect(String(found[0]?.config)).toContain("search_path");
    },
  );
});
