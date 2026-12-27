import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { freshWorkspace, plantChannel } from "../support/approval-seed.js";
import { seedMembers, U } from "../support/members-seed.js";

// The hold check runs at every commit step of every send, on plans a worker has kept since the tables were small.
const env = readTestEnv();
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await seedMembers(client);
    for (const table of ["app.operations", "app.operation_evidence"])
      await client.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
  });
});
afterAll(async () => {
  await db.drop();
});

interface Target {
  ws: string;
  channel: string;
}

// Posts of one channel, each with one publish operation: a published one carries the proof of its send.
async function plant(
  target: Target,
  count: number,
  state: "published" | "pending",
  schedule: "in_progress" | "settled" = "in_progress",
): Promise<string[]> {
  return admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const made = await client.query(
      `WITH ids AS (SELECT uuidv7() AS pid, uuidv7() AS vid FROM generate_series(1, $4::int)),
         ps AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
           SELECT pid, $1, 'user', $2, 'scheduled' FROM ids),
         vs AS (INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, schedule_state, presence)
           SELECT vid, $1, pid, $3, $6, 'present' FROM ids),
         os AS (INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index,
             state, effect, fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
           SELECT $1, vid, $3, 'approval-floor', 'publish.approval-floor', 'publish', 0, $5, 'none', 1, 'S', now(),
             now() + interval '2 hours', 'hold-' || vid, $2 FROM ids RETURNING id, state),
         es AS (INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, source)
           SELECT $1, id, 'accepted', 'receipt', 'post', 'fixture' FROM os WHERE state = 'published')
       SELECT id FROM os`,
      [target.ws, U.editor, target.channel, count, state, schedule],
    );
    await client.query("COMMIT");
    return made.rows.map((row) => row.id as string);
  });
}

// A second publish operation of the same part: the post was sent before, and that send is proven.
async function sentBefore(op: string): Promise<void> {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `WITH os AS (INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind,
           part_index, state, effect, fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker,
           requested_by)
         SELECT workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, 'failed', effect, 1, 'S',
           due_at, lateness_deadline, 'before-' || id, requested_by FROM app.operations WHERE id = $1
         RETURNING workspace_id, id)
       INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, source)
         SELECT workspace_id, id, 'accepted', 'receipt', 'post', 'fixture' FROM os`,
      [op],
    );
    await client.query("COMMIT");
  });
}

async function asked(worker: Client, ws: string, op: string): Promise<{ held: boolean; blocks: number }> {
  const call = "SELECT app.ledger_part_proven($1, $2) AS held";
  const held = (await worker.query(call, [ws, op])).rows[0].held as boolean;
  const plan = (await worker.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${call}`, [ws, op])).rows[0];
  const top = plan["QUERY PLAN"][0].Plan;
  return { held, blocks: top["Shared Hit Blocks"] + top["Shared Read Blocks"] };
}

// The rows of the operations table one call reads; the call's own writes are taken back.
async function read(client: Client, sql: string, params: string[]): Promise<number> {
  const counted = async () =>
    (
      await client.query(
        `SELECT (seq_tup_read + idx_tup_fetch)::int AS read FROM pg_stat_xact_user_tables
         WHERE schemaname = 'app' AND relname = 'operations'`,
      )
    ).rows[0]?.read as number;
  await client.query("SAVEPOINT asked");
  const before = await counted();
  await client.query(sql, params);
  const after = await counted();
  await client.query("ROLLBACK TO SAVEPOINT asked");
  return after - before;
}

// A transaction as the caller of the function: a definer's helper by its owner, a route's by a member.
async function inTransaction(
  as: "definer" | "member" | "worker",
  ws: string,
  run: (client: Client) => Promise<void>,
) {
  await admin(async (client) => {
    await client.query("BEGIN");
    if (as === "definer") await client.query("SET LOCAL ROLE shoutory_definer");
    else if (as === "worker") {
      await client.query(
        "SELECT set_config('app.principal_kind', 'job', true), set_config('app.job_purpose', 'ledger', true)",
      );
      await client.query("SET LOCAL ROLE shoutory_worker");
    } else {
      await client.query(
        `SELECT set_config('app.principal_kind', 'user', true), set_config('app.principal_id', $1, true),
           set_config('app.workspace_ids', $2, true)`,
        [U.editor, `{${ws}}`],
      );
      await client.query("SET LOCAL ROLE shoutory_app");
    }
    await client.query("SET LOCAL plan_cache_mode = force_generic_plan");
    await run(client);
    await client.query("ROLLBACK");
  });
}

describe("the operations the steps around a proven part read", () => {
  it.each([
    {
      step: "taking the part's operations",
      as: "definer" as const,
      sql: "SELECT app.ledger_lock_part($1, $2)",
      on: "again" as const,
    },
    {
      step: "settling what a proof means for the part",
      as: "definer" as const,
      sql: "SELECT * FROM app.ledger_apply_part_proof($1, $2, false)",
      on: "again" as const,
    },
    {
      step: "a person's late publish",
      as: "member" as const,
      sql: "SELECT * FROM app.resolve_operation($1, $2, 'publish_late', '{}'::jsonb)",
      on: "stuck" as const,
    },
  ])(
    "are those of its own part, among thousands, on a plan kept from the start: $step",
    async ({ as, sql, on }) => {
      const target = await emptied(true);
      const [again, stuck] = (await plant(target, 2, "pending")) as [string, string];
      await sentBefore(again);
      await admin((client) =>
        client.query("UPDATE app.operations SET state = 'needs_human' WHERE id = $1", [stuck]),
      );
      const params = [target.ws, on === "again" ? again : stuck];
      await inTransaction(as, target.ws, async (client) => {
        await read(client, sql, params);
        await plant(target, 3000, "published");
        expect(await read(client, sql, params)).toBeLessThan(100);
      });
    },
    60_000,
  );
});

describe("the operations one admission reads when no removal is waiting to go on", () => {
  it.each([
    { known: "taken while the tables were empty", analyze: true },
    { known: "of nothing", analyze: false },
  ])(
    "are a few among thousands of sent posts, on a plan kept from the start, with statistics $known",
    async ({ analyze }) => {
      // Posts left being sent by the rows above would be threads to go on.
      await admin((client) => client.query("TRUNCATE app.posts CASCADE"));
      const target = await emptied(analyze);
      const call = "SELECT * FROM app.admit_due_targets(100, $1::jsonb)";
      await inTransaction("worker", target.ws, async (client) => {
        await read(client, call, ["{}"]);
        await plant(target, 3000, "published", "settled");
        expect(await read(client, call, ["{}"])).toBeLessThan(100);
      });
    },
    60_000,
  );
});

// Both tables empty, with what the planner knows about them cleared or taken as they stand.
async function emptied(analyze: boolean): Promise<Target> {
  return admin(async (client) => {
    await client.query("TRUNCATE app.operations, app.operation_evidence CASCADE");
    for (const table of ["operations", "operation_evidence"])
      await client.query("SELECT pg_clear_relation_stats('app', $1)", [table]);
    if (analyze) await client.query("ANALYZE app.operations, app.operation_evidence");
    const ws = await freshWorkspace(client);
    return { ws, channel: await plantChannel(client, ws) };
  });
}

describe("the blocks one hold check reads", () => {
  it.each([
    { known: "taken while the tables were empty", analyze: true },
    { known: "of nothing", analyze: false },
  ])(
    "are a few for one post among thousands, on a plan kept from the start, with statistics $known",
    async ({ analyze }) => {
      const target = await emptied(analyze);
      const [alone, again] = (await plant(target, 2, "pending")) as [string, string];
      await sentBefore(again);
      await admin(async (worker) => {
        await worker.query("SET ROLE shoutory_definer");
        await worker.query("SET plan_cache_mode = force_generic_plan");
        const first = [await asked(worker, target.ws, alone), await asked(worker, target.ws, again)];
        expect(first.map((answer) => answer.held)).toEqual([false, true]);
        await plant(target, 3000, "published");
        const later = [await asked(worker, target.ws, alone), await asked(worker, target.ws, again)];
        expect(later.map((answer) => answer.held)).toEqual([false, true]);
        for (const answer of later) expect(answer.blocks).toBeLessThan(60);
      });
    },
    60_000,
  );
});

const PLACED = 5000;
const ELSEWHERE = 95_000;

describe("the operations one placing of a channel's line reads", () => {
  it("are that channel's, among a hundred thousand, on a generic plan", async () => {
    const target = await emptied(false);
    const other = await emptied(false);
    await plant(other, ELSEWHERE, "pending");
    const [head] = (await plant(target, PLACED + 10, "pending")) as [string];
    await admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      // All but ten hold a place already; the head is the oldest of the ten.
      await client.query(
        `UPDATE app.operations o SET next_attempt_at = CASE WHEN n.rank > 10
             THEN now() + n.rank * interval '1 second' ELSE o.due_at END
           FROM (SELECT id, row_number() OVER (ORDER BY due_at, id) AS rank FROM app.operations
             WHERE channel_id = $1) n WHERE o.id = n.id`,
        [target.channel],
      );
      await client.query("COMMIT");
      await client.query("ANALYZE app.operations");
    });
    await inTransaction("worker", target.ws, async (client) => {
      await client.query("SELECT set_config('app.workspace_ids', $1, true)", [`{${target.ws}}`]);
      const call = "SELECT * FROM app.operation_line_place($1, $2, 100, 500)";
      // The channel's rows are read once for the line, and the few it writes again.
      expect(await read(client, call, [target.ws, head])).toBeLessThan(PLACED + 500);
    });
  }, 300_000);
});

const WAITING = 20_000;
const BATCH = 47;
const MARK = "SELECT * FROM app.outbox_mark_set($1::uuid[], $2::text[], $3::integer[])";
const EVENTS_READ = `SELECT coalesce(sum(seq_tup_read + coalesce(idx_tup_fetch, 0)), 0)::int AS read
  FROM pg_stat_xact_all_tables WHERE schemaname = 'app' AND relname LIKE 'outbox\\_2%'`;

// The outbox empty, with what the planner knows about it cleared or taken as it stands.
async function emptiedOutbox(analyze: boolean): Promise<void> {
  await admin(async (client) => {
    await client.query("TRUNCATE app.outbox");
    const parts = await client.query(
      "SELECT inhrelid::regclass::text AS part FROM pg_inherits WHERE inhparent = 'app.outbox'::regclass",
    );
    for (const { part } of parts.rows as { part: string }[]) {
      await client.query(`ALTER TABLE ${part} SET (autovacuum_enabled = false)`);
      await client.query("SELECT pg_clear_relation_stats('app', $1)", [part.replace("app.", "")]);
    }
    if (analyze) await client.query("ANALYZE app.outbox");
  });
}

// Claimed events still waiting, each of a transaction of its own as far as their order goes, and a batch of them.
async function waiting(client: Client): Promise<[string[], string[], number[]]> {
  await client.query(
    `INSERT INTO app.outbox (xid, type, payload, attempts, claimed_until)
     SELECT g::text::xid8, 'post.created', '{}', 1, now() + interval '1 hour' FROM generate_series(1, $1::int) g`,
    [WAITING],
  );
  const picked = await client.query(
    "SELECT id, created_at::text AS at FROM app.outbox ORDER BY xid OFFSET 5000 LIMIT $1",
    [BATCH],
  );
  const rows = picked.rows as { id: string; at: string }[];
  return [rows.map((row) => row.id), rows.map((row) => row.at), rows.map(() => 1)];
}

describe("the events one marking of a batch reads", () => {
  it.each([
    { known: "taken while the outbox was empty", analyze: true },
    { known: "of nothing", analyze: false },
  ])(
    "are its own, among thousands, on a plan kept from the start, with statistics $known",
    async ({ analyze }) => {
      await emptiedOutbox(analyze);
      await admin(async (client) => {
        await client.query("SET plan_cache_mode = force_generic_plan");
        await client.query(MARK, [[], [], []]);
        const batch = await waiting(client);
        await client.query("BEGIN");
        const counted = async () => (await client.query(EVENTS_READ)).rows[0]?.read as number;
        const before = await counted();
        const plan = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${MARK}`, batch);
        const read = (await counted()) - before;
        await client.query("ROLLBACK");
        const top = plan.rows[0]["QUERY PLAN"][0].Plan;
        expect(top["Actual Rows"]).toBe(BATCH);
        expect(read).toBe(BATCH);
        // A row's own writes into four indexes, and no walk through the whole of one.
        expect(top["Shared Hit Blocks"] + top["Shared Read Blocks"]).toBeLessThan(BATCH * 40);
      });
    },
    60_000,
  );
});
