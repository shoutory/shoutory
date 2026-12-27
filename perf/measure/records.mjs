// What a stress case writes down beside its verdict, so that a miss can be explained from the files of the run. Every read
// is made after the part of the case that is timed, locks no row, is cut off after a time and a number of rows, and says
// `notRead` when the database would not answer: a record never fails its case. The rows hold ids, states and times only.
import { asAppSession } from "./app-session.mjs";
import { ATTEMPTS_SQL, PUBLICATION_TIMES_SQL } from "./write-notes.mjs";

const MOST_ROWS = 20_000;
const MOST_SECONDS = 60;

// One statement in a transaction of its own that is rolled back: nothing it did is kept.
async function readOnly(client, work) {
  try {
    await client.query("BEGIN READ ONLY");
    await asAppSession(client);
    await client.query(`SET LOCAL statement_timeout = '${MOST_SECONDS}s'`);
    return await work();
  } catch (error) {
    return { notRead: error.message };
  } finally {
    await client.query("ROLLBACK").catch((error) => {
      process.stderr.write(`a record's transaction did not roll back: ${error.message}\n`);
    });
  }
}

const read = (client, sql, values) =>
  readOnly(client, async () => {
    const limited = `SELECT * FROM (${sql}) AS record LIMIT ${MOST_ROWS}`;
    return (await client.query(limited, values)).rows;
  });

// The times of the publications of whole workspaces rather than of named posts.
const byWorkspace = (sql) => sql.replace("v.post_id = ANY", "v.workspace_id = ANY");

// How long each workspace's last post waited for its first attempt, from when it was due or planted, whichever was later.
const QUIET_SQL = `SELECT o.workspace_id AS workspace,
    round(max(extract(epoch FROM first.at - greatest(o.due_at, $2::timestamptz)))::numeric, 1)::float8 AS seconds
  FROM app.operations o
  JOIN LATERAL (SELECT min(a.started_at) AS at FROM app.operation_attempts a
    WHERE a.workspace_id = o.workspace_id AND a.operation_id = o.id) AS first ON true
  WHERE o.workspace_id = ANY ($1::uuid[]) AND o.kind = 'publish' GROUP BY 1 ORDER BY 2 DESC`;

/** Case 11: each post's times and every attempt, and the wait of each workspace that had only a few posts. */
export async function recordBurst(run, world, { workspaces, quiet, began }) {
  const since = [workspaces, began.getTime() / 1000];
  run.write("case-11-times.json", {
    posts: await read(world.client, byWorkspace(PUBLICATION_TIMES_SQL), since),
    attempts: await read(world.client, byWorkspace(ATTEMPTS_SQL), since),
    quiet: await read(world.client, QUIET_SQL, [quiet, began]),
  });
}

/** The read by which `app.outbox_claim` picks events, without the lock it takes on them. */
export const CLAIM_PICK = `WITH RECURSIVE waiting(name) AS (
    (SELECT o.type FROM app.outbox AS o
      WHERE $1::text[] IS NULL AND o.dispatched_at IS NULL AND o.dead_at IS NULL
      ORDER BY o.type LIMIT 1)
    UNION ALL
    SELECT n.type FROM waiting AS w CROSS JOIN LATERAL (SELECT o.type FROM app.outbox AS o
      WHERE o.dispatched_at IS NULL AND o.dead_at IS NULL AND o.type > w.name ORDER BY o.type LIMIT 1) AS n),
  wanted AS (
    SELECT w.name FROM waiting AS w
    UNION ALL
    SELECT DISTINCT listed.name FROM unnest($1::text[]) AS listed(name)),
  picked AS (
    SELECT p.created_at, p.id, p.xid
    FROM wanted AS t
    CROSS JOIN LATERAL (
      SELECT o.created_at, o.id, o.xid
      FROM app.outbox AS o
      WHERE o.type = t.name AND o.dispatched_at IS NULL AND o.dead_at IS NULL
        AND (o.claimed_until IS NULL OR o.claimed_until < clock_timestamp())
        AND o.xid < pg_snapshot_xmin(pg_current_snapshot())
        AND (o.type <> 'import.fetch' OR (SELECT count(*) FROM app.outbox AS f
          WHERE f.type = 'import.fetch' AND f.payload ->> 'job_id' = o.payload ->> 'job_id'
            AND f.dispatched_at IS NULL AND f.dead_at IS NULL
            AND (f.claimed_until >= clock_timestamp()
              OR (f.claimed_until IS NULL OR f.claimed_until < clock_timestamp()) AND (f.xid, f.id) < (o.xid, o.id))) < 2)
      ORDER BY o.xid, o.id LIMIT $3) AS p
    WHERE $2::text[] IS NULL OR t.name <> ALL ($2::text[])
    ORDER BY p.xid, p.id LIMIT $3)
  SELECT * FROM picked`;
const CLAIM_BATCH = 100;
const NO_SUCH_TYPE = "perf.nobody_waits";

// Planned as the function runs it: as the definer, under the claim's job purpose.
const claimPlan = (client, type) =>
  readOnly(client, async () => {
    await client.query("SET LOCAL ROLE shoutory_definer");
    await client.query("SELECT set_config('app.job_purpose', 'outbox_claim', true)");
    const plan = await client.query(`EXPLAIN (ANALYZE, BUFFERS) ${CLAIM_PICK}`, [[type], null, CLAIM_BATCH]);
    return plan.rows.map((line) => line["QUERY PLAN"]);
  });

/** The claim's plan for a type with events waiting and for one with none. */
export async function claimPlans(client, waiting) {
  return {
    "with work": await claimPlan(client, waiting),
    "without work": await claimPlan(client, NO_SUCH_TYPE),
  };
}

const WAITING_SQL = `SELECT type, workspace_id, count(*)::int AS waiting,
    count(*) FILTER (WHERE dead_at IS NOT NULL)::int AS dead
  FROM app.outbox WHERE dispatched_at IS NULL GROUP BY type, workspace_id ORDER BY 3 DESC`;

/** Case 17: the events not yet dispatched, by type and workspace, and the claim's plans, under `label`. */
export async function recordWaiting(run, world, label) {
  const events = await read(world.client, WAITING_SQL);
  const most = Array.isArray(events) && events[0] ? events[0].type : NO_SUCH_TYPE;
  run.waitingEvents = {
    ...run.waitingEvents,
    [label]: { events, claim: await claimPlans(world.client, most) },
  };
  run.write("case-17-events.json", run.waitingEvents);
}

const NETWORK_SENDS_SQL = `SELECT a.operation_id AS operation, v.channel_id AS channel, a.started_at, a.finished_at,
    a.http_status, a.error_class
  FROM app.operation_attempts a
  JOIN app.operations o ON o.workspace_id = a.workspace_id AND o.id = a.operation_id
  JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
  JOIN app.channels c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
  WHERE c.provider_id = $1 AND a.step = 'commit' AND a.started_at >= $2 ORDER BY a.started_at`;
const STATES_SQL = `SELECT state, at, until AS next_try FROM public.perf_writes
  WHERE kind = 'operations' AND operation_id = $1 ORDER BY at`;

/** Case F2: every send of the network since the case began, and the post furthest past its limit with its states. */
export async function recordRefusals(run, world, { network, since, worst }) {
  run.write("case-f2-sends.json", {
    worst,
    sends: await read(world.client, NETWORK_SENDS_SQL, [network, since]),
    states: await read(world.client, STATES_SQL, [worst?.operation ?? null]),
  });
}
