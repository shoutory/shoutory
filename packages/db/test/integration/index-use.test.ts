import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error the seed is plain JavaScript with no declaration file
import { seedOne } from "../../../../perf/all-clients-seed.mjs";
// @ts-expect-error the measurement modules are plain JavaScript with no declaration file
import { replicate } from "../../../../perf/measure/seed.mjs";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const WORKSPACES = 500;
const POSTS_EACH = 400;
const ROWS = WORKSPACES * POSTS_EACH;
const t = approvalDb();

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
}

const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

// The plan as PostgreSQL chooses it; the indexes named in `dropped` are removed inside a transaction that is rolled back.
async function plan(sql: string, dropped: string[] = []): Promise<PlanNode[]> {
  return t.admin(async (client) => {
    await client.query("BEGIN");
    try {
      for (const index of dropped) await client.query(`DROP INDEX app.${index}`);
      const answer = await client.query(`EXPLAIN (FORMAT JSON) ${sql}`);
      return nodes(answer.rows[0]["QUERY PLAN"][0].Plan);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

interface World {
  one: string;
  all: string[];
}

interface Hot {
  name: string;
  table: string;
  indexes: string[];
  sql: (world: World) => string;
}

const list = (ids: string[]) => ids.map((id) => `'${id}'`).join(", ");

// The hot read queries that exist at the tip, as the routes and the claim run them, over 500 workspaces. The analytics
// read model does not exist yet, so it has no row.
const HOT: Hot[] = [
  {
    name: "the claim of due publish operations",
    table: "operations",
    indexes: ["operations_claim_order_idx"],
    sql: () => `SELECT o.id FROM app.operations AS o
      JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      WHERE o.state = 'pending' AND o.queue = 'publish.fixture-oauth' AND o.next_attempt_at <= clock_timestamp()
        AND clock_timestamp() <= o.lateness_deadline + o.blocked_total AND c.connection_state = 'connected'
      ORDER BY o.priority DESC, o.next_attempt_at, o.id LIMIT 50 FOR UPDATE OF o SKIP LOCKED`,
  },
  {
    name: "the calendar range read",
    table: "post_variants",
    indexes: ["post_variants_calendar_idx", "post_variants_scheduled_idx"],
    sql: ({ one }) => `SELECT v.variant_id FROM app.calendar_items_v AS v WHERE v.workspace_id = '${one}'
      AND v.due_at >= now() AND v.due_at < now() + interval '62 days' ORDER BY v.due_at, v.variant_id LIMIT 1001`,
  },
  {
    name: "the next scheduled post of each workspace, for the all-clients list",
    table: "post_variants",
    indexes: ["post_variants_scheduled_idx", "post_variants_calendar_idx", "post_variants_admission_idx"],
    sql: ({ all }) => `SELECT v.workspace_id, min(v.due_at) FROM app.post_variants AS v
      WHERE v.workspace_id IN (${list(all)}) AND v.schedule_state = 'scheduled' AND v.due_at >= clock_timestamp()
      GROUP BY v.workspace_id`,
  },
  {
    name: "the last published result of each workspace, for the all-clients list",
    table: "post_variants",
    indexes: ["post_variants_published_idx"],
    sql: ({ all }) => `SELECT v.workspace_id, max(v.published_at) FROM app.post_variants AS v
      WHERE v.workspace_id IN (${list(all)}) AND v.published_at IS NOT NULL GROUP BY v.workspace_id`,
  },
  {
    name: "the open approval requests of a workspace in order",
    table: "approval_requests",
    indexes: ["approval_requests_open_idx"],
    sql: ({
      one,
    }) => `SELECT x.id FROM app.approval_requests AS x WHERE x.workspace_id = '${one}' AND x.state = 'open'
      ORDER BY x.created_at, x.id LIMIT 50`,
  },
];

// One pending publish operation for each variant, written past the foreign keys and triggers as the superuser: the first
// hundred of each workspace are due now and the rest wait for later, as held scheduled posts do. Every published post
// also gets an approved request, so the open requests are a few among many.
const BULK = `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect, fencing_token,
    last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, requested_by)
  SELECT v.workspace_id, v.id, v.channel_id, 'fixture-oauth', 'publish.fixture-oauth', 'publish', 'pending', 'none', 1, 'S',
      now(), CASE WHEN v.n <= 100 THEN now() - interval '1 minute' ELSE now() + v.n * interval '1 minute' END,
      now() + interval '2 hours', 'index-use-' || v.id, '${U.editor}'
    FROM (SELECT v.*, row_number() OVER (PARTITION BY v.workspace_id) AS n FROM app.post_variants AS v) AS v;
INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan, state,
    variant_fingerprints, requested_by, created_at)
  SELECT p.workspace_id, p.id, v.id, 'publish', pol.id, 1,
      jsonb_build_array(jsonb_build_object('step_no', 1, 'kind', 'members', 'min_approvals', 1, 'approvers', '[]'::jsonb)),
      'approved', '{}'::jsonb, '${U.editor}', now() - random() * interval '90 days'
    FROM app.posts AS p
    JOIN app.post_versions AS v ON v.workspace_id = p.workspace_id AND v.post_id = p.id
    JOIN app.approval_policies AS pol ON pol.workspace_id = p.workspace_id
   WHERE p.status = 'published';
COMMIT;`;

const world: World = { one: "", all: [] };
beforeAll(async () => {
  await t.admin(async (client) => {
    const source = await freshWorkspace(client);
    await client.query(seedOne(source, POSTS_EACH));
    await replicate(client, { sources: [source], copies: WORKSPACES - 1 });
    await client.query(BULK);
    // A statistics sample of every row, so the plan chosen does not change from one run to the next.
    await client.query("SET default_statistics_target = 1000");
    await client.query(
      "ANALYZE app.posts, app.post_variants, app.approval_requests, app.operations, app.channels",
    );
  });
  const ids = await t.rows("SELECT id FROM app.workspaces WHERE name LIKE 'approval-%'");
  world.all = ids.map((row) => row.id);
  world.one = world.all[0] ?? "";
}, 600_000);

const readsIndex = (found: PlanNode[], hot: Hot) =>
  found.some((node) => node["Index Name"] !== undefined && hot.indexes.includes(node["Index Name"])) &&
  !found.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === hot.table);

describe("the plans of the hot read queries on 200,000 rows", () => {
  it("run against 500 workspaces holding at least 200,000 variants", async () => {
    const [row] = await t.rows("SELECT count(*)::int AS n FROM app.post_variants");
    expect(world.all.length).toBeGreaterThanOrEqual(WORKSPACES);
    expect(row?.n).toBeGreaterThanOrEqual(ROWS);
  });

  it.each(HOT)("$name reads its index and never scans the big table in sequence", async (hot) => {
    expect(readsIndex(await plan(hot.sql(world)), hot)).toBe(true);
  });

  it.each(HOT)("$name fails that check once its indexes are dropped", async (hot) => {
    expect(readsIndex(await plan(hot.sql(world), hot.indexes), hot)).toBe(false);
  });
});

// A channel gathers every operation of its life, so its detail screen must read the newest ones in index order.
const CHANNEL_OPERATIONS = 3000;
const LATEST_OF_CHANNEL = (
  workspace: string,
  channel: string,
) => `SELECT id, kind, state, updated_at FROM app.operations
  WHERE workspace_id = '${workspace}' AND channel_id = '${channel}' ORDER BY created_at DESC, id DESC LIMIT 20`;

describe("the channel detail read on a channel with a long history", () => {
  let channel = "";
  beforeAll(async () => {
    await t.admin(async (client) => {
      const seeds = await client.query(
        `SELECT channel_id, variant_id FROM app.operations WHERE workspace_id = '${world.one}' LIMIT 1`,
      );
      channel = seeds.rows[0].channel_id;
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(
          `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
            fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, created_at)
          SELECT '${world.one}', '${seeds.rows[0].variant_id}', '${channel}', 'fixture-oauth', 'publish.fixture-oauth',
              'edit', 'failed', 'none', 1, 'S', now(), now() + interval '2 hours', 'channel-history-' || n,
              '${U.editor}', now() - n * interval '1 minute'
            FROM generate_series(1, ${CHANNEL_OPERATIONS}) AS n`,
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      await client.query("ANALYZE app.operations");
    });
  }, 120_000);

  it("the channel's latest operation is read in index order", async () => {
    const found = await plan(LATEST_OF_CHANNEL(world.one, channel));
    expect(found.some((node) => node["Index Name"] === "operations_channel_idx")).toBe(true);
    expect(found.some((node) => node["Node Type"] === "Sort")).toBe(false);
  });
});
