import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

describe("constraints added unvalidated by earlier files", () => {
  it.each([
    ["post_variants", "post_variants_due_disambiguation_check"],
    ["posts", "posts_queue_fkey"],
    ["posts", "posts_queue_slot_check"],
    ["posts", "posts_recurrence_rule_fkey"],
    ["posts", "posts_campaign_fkey"],
    ["posts", "posts_evergreen_item_fkey"],
    ["rate_buckets", "rate_buckets_scope_check"],
    ["operations", "operations_approval_grant_fkey"],
    ["channels", "channels_connected_via_fkey"],
    ["oauth_flows", "oauth_flows_share_link_fkey"],
  ])("%s.%s is validated", async (table, name) => {
    const found = await withAdminClient(env, db.name, (client) =>
      client.query(
        `SELECT c.convalidated FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'app' AND t.relname = $1 AND c.conname = $2`,
        [table, name],
      ),
    );
    expect(found.rows[0]?.convalidated).toBe(true);
  });
});
