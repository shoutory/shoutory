import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { openTx } from "../support/race.js";

// The approval policy is three tables written only through two definers. This file holds the security floor: who may
// call each definer, that a policy cannot name a member of another workspace, and what the app role may do to the tables.
const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const seat = (user: string, workspace: string): TenantCtx => ({
  ...asUser(user),
  organizationId: OA,
  workspaceIds: [workspace],
  writeWorkspaceId: workspace,
});
const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };

interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[] = []): Promise<Answer> {
  const client = await openTx(db.pool("app"), ctx);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return { rows: answer, error: undefined };
  } catch (error) {
    return { rows: [], error: error as Answer["error"] };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const SAVE = "SELECT * FROM app.save_approval_policy($1, $2, $3, $4, $5, $6::jsonb)";
const DEACTIVATE = "SELECT * FROM app.deactivate_approval_policy($1, $2, $3)";
const stepsOf = (...approvers: string[]) =>
  JSON.stringify([{ kind: "members", min_approvals: 1, approvers }]);
const save = (ctx: TenantCtx, workspace = WA, approvers: string[] = [U.approver]) =>
  exec(ctx, SAVE, [workspace, null, false, true, null, stepsOf(...approvers)]);

afterEach(async () => {
  await rows("DELETE FROM app.approval_step_approvers");
  await rows("DELETE FROM app.approval_policy_steps");
  await rows("DELETE FROM app.approval_policies");
});
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
});
afterAll(() => db.drop());

const policyCount = async () => (await rows("SELECT count(*)::int AS n FROM app.approval_policies"))[0]?.n;

describe("who may save or turn off the approval policy", () => {
  it.each([
    { who: "owner", ctx: seat(U.owner, WA), code: undefined },
    { who: "admin", ctx: seat(U.admin, WA), code: undefined },
    { who: "editor", ctx: seat(U.editor, WA), code: "SH403" },
    { who: "approver", ctx: seat(U.approver, WA), code: "SH403" },
    { who: "viewer", ctx: seat(U.viewer, WA), code: "SH403" },
    { who: "a member of another workspace", ctx: seat(U.bOwner, WA), code: "42501" },
    { who: "a user in no workspace", ctx: seat(U.outsider, WA), code: "42501" },
    { who: "a portal principal", ctx: PORTAL, code: "42501" },
  ])("$who saving: refused with $code, and a refusal writes nothing", async ({ ctx, code }) => {
    const answer = await exec(ctx, SAVE, [WA, null, false, true, null, stepsOf(U.approver)]);
    expect(answer.error?.code).toBe(code);
    expect(await policyCount()).toBe(code === undefined ? 1 : 0);
  });

  it.each([
    { who: "owner", ctx: seat(U.owner, WA), code: undefined },
    { who: "admin", ctx: seat(U.admin, WA), code: undefined },
    { who: "editor", ctx: seat(U.editor, WA), code: "SH403" },
    { who: "approver", ctx: seat(U.approver, WA), code: "SH403" },
    { who: "viewer", ctx: seat(U.viewer, WA), code: "SH403" },
    { who: "a member of another workspace", ctx: seat(U.bOwner, WA), code: "42501" },
    { who: "a user in no workspace", ctx: seat(U.outsider, WA), code: "42501" },
  ])("$who turning it off: refused with $code, and a refusal leaves it active", async ({ ctx, code }) => {
    await rows("INSERT INTO app.approval_policies (workspace_id) VALUES ($1)", [WA]);
    const answer = await exec(ctx, DEACTIVATE, [WA, 1, true]);
    expect(answer.error?.code).toBe(code);
    expect(await rows("SELECT active FROM app.approval_policies")).toEqual([{ active: code !== undefined }]);
  });

  it("a caller who is no member of the workspace cannot name another workspace's policy", async () => {
    await save(seat(U.owner, WA));
    const answer = await exec(seat(U.bOwner, WB), DEACTIVATE, [WA, 1, true]);
    expect(answer.error?.code).toBe("42501");
    expect(await rows("SELECT active FROM app.approval_policies")).toEqual([{ active: true }]);
  });
});

describe("a policy stays inside its workspace", () => {
  it("a step naming a member of another workspace is refused and nothing is written", async () => {
    const answer = await save(seat(U.owner, WA), WA, [U.bOwner]);
    expect(answer.error?.code).toBe("22023");
    expect(await policyCount()).toBe(0);
  });

  it("an approver row cannot point at a member of another workspace even for an owner-role insert", async () => {
    const ids = await rows(
      `WITH p AS (INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id),
            s AS (INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
                  SELECT $1, p.id, 1, 'members', 1 FROM p RETURNING id)
       SELECT id FROM s`,
      [WA],
    );
    await expect(
      rows("INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)", [
        WA,
        ids[0]?.id,
        U.bOwner,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("removing a member removes them from the step", async () => {
    const [step] = await rows(
      `WITH p AS (INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id),
            s AS (INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
                  SELECT $1, p.id, 1, 'members', 1 FROM p RETURNING id)
       INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id)
       SELECT $1, s.id, $2 FROM s RETURNING step_id`,
      [WA, U.alreadyMember],
    );
    await rows("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
      WA,
      U.alreadyMember,
    ]);
    expect(
      await rows("SELECT user_id FROM app.approval_step_approvers WHERE step_id = $1", [step?.step_id]),
    ).toEqual([]);
  });
});
