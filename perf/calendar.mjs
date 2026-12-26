// Run alone after a build, from the repository root (needs Docker; refuses to start when another container runs):
//
//   node perf/calendar.mjs
//
// Two measurements on the e2e image stack, from one client process with one monotonic clock:
//   1. the calendar read of one 62-day range holding 1,000 scheduled posts (each with a current version and two labels),
//      10 warm-up reads and 200 timed reads, before and after ANALYZE, and the 1,001-post case that is cut at the cap;
//   2. the lag of the live event stream: one session stream is opened, then 100 posts are moved one day further ahead,
//      one at a time, and each lag is the time from the start of the request to the arrival of its event.
// The database clock is never used: the database runs in another machine.
import { assertAlone, call, machine, registerFounder, session, summary } from "./baseline/api-latency.mjs";
import { DAY_MS, move, openStream, plantStatements } from "./calendar-kit.mjs";
import { startStackFor } from "./queue-load.mjs";

const POSTS = 1000;
const WARM_UPS = 10;
const READS = 200;
const MOVES = 100;
const PSQL = ["exec", "-T", "postgres", "psql", "-U", "postgres", "-d", "shoutory", "-v", "ON_ERROR_STOP=1"];
const TABLES = ["posts", "post_variants", "post_versions", "post_labels", "labels"];
const log = (line) => process.stderr.write(`${line}\n`);
const BASE = (workspace) => `/api/v1/workspaces/${workspace}`;

const sqlOf = (composeInStack) => (sql) =>
  composeInStack([...PSQL, "-At", "-F", "\t", "-c", sql]).stdout.trim();

async function seedWorkspace(sql, signIn, webhook) {
  const organization = (await call("POST", "/api/v1/organizations", { name: "calendar org", type: "agency" }))
    .json.data;
  const workspace = (
    await call("POST", "/api/v1/workspaces", {
      organization_id: organization.id,
      name: "calendar perf",
      default_tz: "UTC",
    })
  ).json.data.id;
  const connected = await call("POST", `${BASE(workspace)}/connect/discord/secret`, { secret: webhook });
  const author = (await signIn()).json.user?.id;
  if (!author) throw new Error("the sign-in answer holds no user id");
  const plant = { workspace, channel: connected.json.data.channel_id, author, labels: 2 };
  // Without this, autovacuum analyzes the planted tables within seconds and the reads "before ANALYZE" are not
  // the case of a table that has no statistics yet.
  for (const table of TABLES) sql(`ALTER TABLE app.${table} SET (autovacuum_enabled = false)`);
  // The range posts are due 20 to 60 days ahead; the posts to move (and one to warm the stream) sooner, outside the range.
  for (const statement of plantStatements({ ...plant, count: POSTS, from: 20, to: 60 })) sql(statement);
  for (const statement of plantStatements({ ...plant, count: MOVES + 1, from: 3, to: 10, labels: 0 }))
    sql(statement);
  return { workspace, plant };
}

const analyzedAt = (sql) =>
  sql(
    `SELECT relname, last_analyze, last_autoanalyze FROM pg_stat_user_tables WHERE relname IN (${TABLES.map((table) => `'${table}'`).join(",")}) ORDER BY relname`,
  );

async function timedReads(path, expectedItems) {
  for (let count = 0; count < WARM_UPS; count += 1) await call("GET", path);
  const times = [];
  for (let count = 0; count < READS; count += 1) {
    const { ms, json } = await call("GET", path);
    if (json.data.items.length !== expectedItems)
      throw new Error(`the read held ${json.data.items.length} items, not ${expectedItems}`);
    times.push(ms);
  }
  return summary(times);
}

async function calendarReads(sql, workspace, plant) {
  const from = new Date(Date.now() + 19 * DAY_MS);
  const to = new Date(from.getTime() + 62 * DAY_MS);
  const path = `${BASE(workspace)}/calendar?from=${from.toISOString()}&to=${to.toISOString()}`;
  const stampsBefore = analyzedAt(sql);
  const withoutStatistics = await timedReads(path, POSTS);
  const stampsAfterRun = analyzedAt(sql);
  sql("ANALYZE");
  const withStatistics = await timedReads(path, POSTS);
  for (const statement of plantStatements({ ...plant, count: 1, from: 30, to: 31 })) sql(statement);
  const truncated = (await call("GET", path)).json.data.truncated;
  const atCap = await timedReads(path, POSTS);
  return {
    items: POSTS,
    withoutStatistics,
    withStatistics,
    capCase: { truncated, ...atCap },
    stampsBefore,
    stampsAfterRun,
  };
}

async function streamLag(sql, workspace) {
  const rows = sql(
    `SELECT p.id, v.id, to_char(v.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
     FROM app.post_variants v JOIN app.posts p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
     WHERE v.workspace_id = '${workspace}' AND v.due_at < now() + interval '11 days' ORDER BY v.due_at`,
  )
    .split("\n")
    .map((line) => line.split("\t"))
    .map(([post, variant, due]) => ({ post, variant, due }));
  if (rows.length !== MOVES + 1) throw new Error(`${rows.length} posts to move, not ${MOVES + 1}`);
  const { cookies } = session;
  const stream = await openStream(workspace, cookies);
  try {
    const warm = await move(workspace, stream, rows[0], cookies);
    if (warm.lag === null) throw new Error("the warm-up move sent no event: the stream is not delivering");
    const samples = [];
    for (const target of rows.slice(1)) samples.push(await move(workspace, stream, target, cookies));
    const seen = samples.filter((one) => one.lag !== null);
    return {
      moves: MOVES,
      misses: samples.length - seen.length,
      lag: summary(seen.map((one) => one.lag)),
      response: summary(samples.map((one) => one.response)),
      resets: stream.state.resets,
      streamEnded: stream.state.ended,
      streamError: stream.state.error,
    };
  } finally {
    stream.close();
  }
}

async function main() {
  assertAlone();
  const stackModule = await import("../e2e/support/stack.ts");
  const simulatorModule = await import("../e2e/fixtures/simulators.ts");
  const { files, stack } = await startStackFor(stackModule, simulatorModule);
  try {
    const sql = sqlOf(stackModule.composeInStack);
    const { signIn } = await registerFounder("calendar owner");
    const { workspace, plant } = await seedWorkspace(
      sql,
      signIn,
      simulatorModule.simulators().discordWebhook,
    );
    log(`${POSTS} posts planted, reading the calendar`);
    const calendar = await calendarReads(sql, workspace, plant);
    log("moving posts with one stream open");
    const stream = await streamLag(sql, workspace);
    process.stdout.write(`${JSON.stringify({ machine: machine(), calendar, stream })}\n`);
  } finally {
    stack.down();
    simulatorModule.removeSimulatorFiles(files);
  }
}

await main();
