import { withUser } from "@shoutory/db/context/scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COUNT } from "../../src/routes/notices/notices.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The count of unread items reads the newest row of each item. Its work must follow the rows of one reader, in the order
// the items are taken in, so a reader with a long history costs what that history costs and no more.
let fx: Fixture;
let ws: string;
let reader: string;

beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "plan-owner");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  reader = (await signedUser(fx, "plan-reader")).id;
  await addWorkspaceMember(fx, ws, reader, "editor");
  await fx.admin((client) =>
    client.query(
      `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, created_at)
       SELECT $1, $2, CASE WHEN i % 2 = 0 THEN 'token_expiry' ELSE 'held_media' END,
         ('00000000-0000-0000-0000-' || lpad((i % 2000)::text, 12, '0'))::uuid, 'l' || i,
         now() - make_interval(secs => i)
       FROM generate_series(1, 20000) AS i`,
      [ws, reader],
    ),
  );
  await fx.admin((client) => client.query("ANALYZE app.notifications"));
}, 60_000);
afterAll(() => fx.close());

interface Plan {
  "Node Type": string;
  "Index Name"?: string;
  Plans?: Plan[];
}
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

describe("the unread count of a reader with a long history", () => {
  it("walks one index in the order of the items and sorts nothing", async () => {
    // With sorting and sequential scans priced out, the plan shows which index can give the order by itself.
    const explained = await withUser(fx.db.pool("app"), reader, async (tx) => {
      await tx.query("SET LOCAL enable_sort = off");
      await tx.query("SET LOCAL enable_seqscan = off");
      return (await tx.query<{ "QUERY PLAN": [{ Plan: Plan }] }>(`EXPLAIN (FORMAT JSON) ${COUNT}`, [ws]))
        .rows;
    });
    const found = nodes(explained[0]?.["QUERY PLAN"][0].Plan as Plan);
    expect(found.some((node) => node["Node Type"] === "Sort")).toBe(false);
    expect(found.filter((node) => node["Index Name"]).map((node) => node["Index Name"])).toEqual([
      "notifications_item_idx",
    ]);
  });
});
