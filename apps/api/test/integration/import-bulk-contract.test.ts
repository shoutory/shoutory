import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROW_REASONS } from "../../src/routes/imports/check.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The closed reason list has one source in the code and one in the database.
let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

const wordsOf = (definition: string) =>
  [...definition.matchAll(/'([a-z_]+)'/g)]
    .map((found) => found[1] as string)
    .filter((word) => word !== "reason");

describe("the closed reason list", () => {
  it("is the same in the code, in the commit_error CHECK and in the errors CHECK, no_eligible_approver included", async () => {
    const checks = await fx.admin(
      async (client) =>
        (
          await client.query(
            `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
             WHERE c.conrelid = 'app.import_rows'::regclass AND c.contype = 'c'
               AND (pg_get_constraintdef(c.oid) LIKE '%commit_error%' OR pg_get_constraintdef(c.oid) LIKE '%reason%')
               AND pg_get_constraintdef(c.oid) LIKE '%no_eligible_approver%'`,
          )
        ).rows as { def: string }[],
    );
    expect(checks).toHaveLength(2);
    for (const { def } of checks) expect(new Set(wordsOf(def))).toEqual(ROW_REASONS);
  });
});
