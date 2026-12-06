// Run alone after a build, from the repository root (needs Docker; refuses to start when another container runs):
//
//   node perf/all-clients.mjs [reads, default 200]
//
// What the all-clients reads cost for a person who reaches 500 workspaces as 5 organizations of 100: one page of 50 clients
// of the clients table, the approvals queue and the channel list, timed from the API on the e2e image stack. Each workspace
// holds 200 posts with a variant across eight statuses, 5 channels (3 connected, 2 waiting for a reconnect; two tokens end
// soon, one with no refresh token) and 5 open approval requests the person may decide, planted by one statement each. The
// clients table is the one with the budget (p95 under 300 ms); the others are written beside it. Each read is timed on the
// tables as planted (no statistics yet, the case of a fresh install) and again after ANALYZE, and the time of
// `approval_inbox` is taken on the same data for the inline test and for the version that asked the shared function.
import { spawnSync } from "node:child_process";
import { POSTS, seedOne, TABLES } from "./all-clients-seed.mjs";
import {
  assertAlone,
  call,
  containerOf,
  createWorkspaces,
  machine,
  refillBuckets,
  registerFounder,
  summary,
  wholeArgument,
} from "./baseline/api-latency.mjs";

const { startStack, flagRemovalDate } = await import("../e2e/support/stack.ts");
const { prepareSimulators, removeSimulatorFiles } = await import("../e2e/fixtures/simulators.ts");

const BUDGET_MS = 300;
const WARM_UPS = 10;
const log = (line) => process.stderr.write(`${line}\n`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = {
  parse(value) {
    if (!UUID.test(value)) throw new Error(`not a uuid: ${value}`);
    return value;
  },
};

function psql(database, sql, ...flags) {
  const ran = spawnSync(
    "docker",
    ["exec", "-i", database, "psql", "-U", "postgres", "-d", "shoutory", "-v", "ON_ERROR_STOP=1", ...flags],
    { encoding: "utf8", input: sql, maxBuffer: 64 * 1024 * 1024 },
  );
  if (ran.status !== 0) throw new Error(`psql failed (${ran.status}): ${ran.stderr.trim().slice(-400)}`);
  return ran.stdout.trim();
}

function seedWorkspaces(database) {
  psql(
    database,
    TABLES.map((table) => `ALTER TABLE app.${table} SET (autovacuum_enabled = false);`).join("\n"),
  );
  const ids = psql(database, "SELECT id FROM app.workspaces ORDER BY id", "-At").split("\n");
  if (ids.length !== 500) throw new Error(`the stack holds ${ids.length} workspaces, not 500`);
  for (const id of ids) uuid.parse(id);
  psql(database, ids.map(seedOne).join("\n"));
}

async function timed(path, reads) {
  for (let count = 0; count < WARM_UPS; count += 1) await call("GET", path);
  const times = [];
  for (let count = 0; count < reads; count += 1) times.push((await call("GET", path)).ms);
  return { ...summary(times), times: times.map((ms) => Math.round(ms * 10) / 10) };
}

async function readAll(base, reads) {
  return {
    clients: await timed(`${base}?limit=50`, reads),
    approvals: await timed(`${base}/approvals?limit=50`, reads),
    channels: await timed(`${base}/channels?limit=50`, reads),
  };
}

// The inbox before the all-clients reads asked the shared function (kept here as `approval_inbox_shared`, made by the
// superuser for this run only) against the inline test it has now. 200 calls of each inside one transaction as the owner
// of one workspace, as the definer sees them.
const SHARED_INBOX = `
CREATE OR REPLACE FUNCTION app.approval_inbox_shared(p_ws uuid, p_after jsonb, p_limit integer)
RETURNS TABLE (request_id uuid, post_id uuid, kind text, version_id uuid, version_no integer, current_step integer,
  step_count integer, due_at timestamptz, stale boolean, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  after_due constant timestamptz := (p_after ->> 'due_at')::timestamptz;
  after_id constant uuid := (p_after ->> 'id')::uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  RETURN QUERY
    SELECT s.id, s.post_id, s.kind, s.version_id, s.version_no, s.current_step, jsonb_array_length(s.step_plan),
        s.due, app.approval_is_stale(p_ws, s.kind, s.version_id, s.variant_fingerprints), s.created_at
      FROM (
        SELECT x.*, own.version_no, (SELECT coalesce(min(v.due_at), 'infinity'::timestamptz) FROM app.post_variants AS v
            WHERE v.workspace_id = p_ws AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(x.variant_fingerprints) AS k)) AS due
          FROM app.approval_requests AS x
          JOIN app.post_versions AS own ON own.workspace_id = x.workspace_id AND own.id = x.version_id
          WHERE x.workspace_id = p_ws AND x.state = 'open' AND app.approval_may_decide(p_ws, x.id, caller)
      ) AS s
      WHERE after_id IS NULL OR (s.due, s.id) > (after_due, after_id)
      ORDER BY s.due, s.id
      LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;`;

function inboxTimes(database) {
  psql(database, SHARED_INBOX);
  const owner = psql(
    database,
    "SELECT m.user_id FROM app.workspace_members m JOIN app.roles r ON r.id = m.role_id AND r.key = 'owner' LIMIT 1",
    "-At",
  );
  const ws = psql(
    database,
    `SELECT workspace_id FROM app.approval_requests WHERE state = 'open' LIMIT 1`,
    "-At",
  );
  uuid.parse(owner);
  uuid.parse(ws);
  const probe = (call) => `
BEGIN;
SELECT set_config('app.principal_kind', 'user', true), set_config('app.principal_id', '${owner}', true),
  set_config('app.workspace_ids', '{${ws}}', true);
\\timing on
SELECT count(*) FROM generate_series(1, 200) AS g CROSS JOIN LATERAL ${call} AS i;
ROLLBACK;`;
  const read = (out) => Number(/Time: ([\d.]+) ms/.exec(out)?.[1]);
  return {
    callsEach: 200,
    sharedFunctionTotalMs: read(psql(database, probe(`app.approval_inbox_shared('${ws}', NULL, 50)`))),
    inlineTotalMs: read(psql(database, probe(`app.approval_inbox('${ws}', NULL, 50)`))),
  };
}

async function main() {
  const reads = wholeArgument(2, 200, "the number of reads");
  assertAlone();
  const files = await prepareSimulators();
  const stack = startStack(flagRemovalDate(), files.env);
  try {
    process.env.SHOUTORY_E2E_MAIL_URL = stack.mailUrl;
    const database = containerOf(stack.project, "postgres");
    await registerFounder("perf all clients");
    const first = (await call("POST", "/api/v1/organizations", { name: "perf org 1", type: "agency" })).json
      .data;
    await call("POST", "/api/v1/workspaces", {
      organization_id: first.id,
      name: "perf first",
      default_tz: "UTC",
    });
    await createWorkspaces(first, refillBuckets(database));
    const listed = (await call("GET", "/api/v1/organizations?limit=100")).json.data;
    const org = listed.find((one) => one.type === "agency");
    if (!org) throw new Error("the founder has no agency organization");
    const seeding = performance.now();
    seedWorkspaces(database);
    log(`seeded 500 workspaces in ${Math.round((performance.now() - seeding) / 1000)} s`);
    // The client's pooled connection has been idle since the list above; the server closes an idle connection after
    // about five seconds, so a read sent just then can meet the closing socket. Waiting lets both ends drop it.
    await new Promise((done) => setTimeout(done, 10_000));
    const base = `/api/v1/organizations/${org.id}/all-clients`;
    log(`reading ${reads} times from ${base}`);
    const withoutStatistics = await readAll(base, reads);
    psql(database, "ANALYZE");
    const withStatistics = await readAll(base, reads);
    const result = {
      machine: machine(),
      workspaces: 500,
      postsEach: POSTS,
      reads,
      withoutStatistics,
      withStatistics,
      inbox: inboxTimes(database),
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    for (const [name, one] of [
      ["without statistics", withoutStatistics],
      ["with statistics", withStatistics],
    ]) {
      if (!one.clients || one.clients.p95 >= BUDGET_MS) {
        throw new Error(
          `the clients table p95 is ${one.clients?.p95} ms ${name}; the budget is under ${BUDGET_MS} ms`,
        );
      }
    }
  } finally {
    stack.down();
    removeSimulatorFiles(files);
  }
}

await main();
