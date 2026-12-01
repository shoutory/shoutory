import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, attempt, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";

// The runtime role may write the two calendar columns of a workspace it belongs to, and gains no other write.
const env = readTestEnv();
let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await withAdminClient(env, db.name, (client) => seedMembers(client));
});
afterAll(() => db.drop());

// The Admin of workspace A as the server sets the context: the workspaces the person belongs to and the one it writes in.
const ADMIN = { ...asUser(U.admin), organizationId: OA, workspaceIds: [WA], writeWorkspaceId: WA };
const SET = "UPDATE app.workspaces SET week_start = 7, weekend_days = '{5,6}' WHERE id = $1 RETURNING id";
const READ = ["SELECT week_start, weekend_days FROM app.workspaces WHERE id = $1"] as const;

describe("the app role and the calendar columns of a workspace", () => {
  it("may update week_start and weekend_days of the workspace it works in", async () => {
    const done = await attempt(db.pool("app"), ADMIN, SET, [WA], [READ[0], [WA]]);
    expect(done.error).toBeUndefined();
    expect(done.after).toEqual([{ week_start: 7, weekend_days: [5, 6] }]);
  });

  it("updates nothing in a workspace it does not work in", async () => {
    const done = await attempt(db.pool("app"), ADMIN, SET, [WB]);
    expect([done.error, done.rows]).toEqual([undefined, []]);
  });
});
