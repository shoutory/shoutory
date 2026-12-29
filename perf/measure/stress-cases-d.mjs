// The stress cases of the run on a large database: a burst due over a backlog that is not, reads of a long log beside
// searches that run at once, and the purge of a large removed workspace. Each one only observes: what it concludes is in
// `stress.mjs`, and what it saw is written to a file before that, however far the case got.
import { APP_URL, summary } from "../baseline/api-latency.mjs";
import { PLANT_BATCH, plantStatements } from "../calendar-kit.mjs";
import {
  EXPIRED_TABLES,
  expiredCounts,
  expiredDue,
  expiredStatements,
  operationsFor,
  tableSeconds,
  writes,
} from "./expired-rows.mjs";
import { planted } from "./planting.mjs";
import { recordBurst, recordWaiting } from "./records.mjs";
import { seedPeople } from "./seed.mjs";
import { streamClient } from "./stress-cases.mjs";
import { disturbed, exchange, principal, unanswered } from "./stress-cases-c.mjs";
import {
  AFTER_FAULT_SECONDS,
  awaitedLater,
  concluded,
  containers,
  dbNow,
  manifestOf,
  observing,
  rows,
  STEADY_MS,
  workerLogs,
} from "./stress-world.mjs";
import { sampleDrain } from "./trouble.mjs";

// Past this a post of the burst is missed, so a longer wait would only repeat that.
const BURST_WAIT_SECONDS = 600;
// The wait for the burst's end, and the planting before it.
const BACKLOG_CASE_SECONDS = BURST_WAIT_SECONDS + 300;

/** The most the backlog case's load lasts. Its phase limit is worked out from this. */
export const LARGE_LOAD_SECONDS = {
  case11: STEADY_MS / 1000 + BACKLOG_CASE_SECONDS + AFTER_FAULT_SECONDS,
};
const BACKLOG_DAYS = { from: 1, to: 60 };
// Due within the last minute, so admission finds all of the burst on its next tick.
const BURST_DAYS = { from: -1 / 1440, to: 0 };
// Webhook numbers of their own, past those of the load and the leak check.
const FIRST_NUMBER = 100;

const even = (total, parts) =>
  Array.from({ length: parts }, (_, at) => Math.floor(total / parts) + (at < total % parts ? 1 : 0));

/** How many posts of the burst go to each channel of the one workspace, and to each of the other workspaces. */
export const burstShares = ({ burst, inOne, channels, others }) => ({
  inOne: even(inOne, channels),
  others: even(burst - inOne, others),
});

// A plan's first line says only how long it took, so the statement's first is kept with it.
const headOf = (notice) => notice.split("\n").slice(0, 2).join("\n");

/**
 * The plan and the time of the statement that holds `marker`, from the notices `auto_explain` sent; when none holds
 * it, how many came and how each began.
 */
export function planOf(notices, marker) {
  const found = notices.find((notice) => notice.includes(marker));
  if (!found) return { ms: null, plan: "", notices: notices.length, heads: notices.map(headOf) };
  return { ms: Number(/duration: ([\d.]+) ms/.exec(found)?.[1] ?? Number.NaN), plan: found };
}

// The plans of what `sql` ran inside the database, under the settings the app would hold; nothing it wrote is kept.
export async function explained(world, settings, sql, values) {
  const session = await world.connect();
  const notices = [];
  session.on("notice", (notice) => notices.push(notice.message));
  try {
    for (const one of [
      "LOAD 'auto_explain'",
      // The measured server reports one statement in twenty.
      "SET auto_explain.sample_rate = 1",
      "SET auto_explain.log_min_duration = 0",
      "SET auto_explain.log_nested_statements = on",
      "SET auto_explain.log_analyze = on",
      "SET auto_explain.log_buffers = on",
      "SET client_min_messages = log",
      "BEGIN",
    ])
      await session.query(one);
    for (const [name, value] of Object.entries(settings))
      await session.query("SELECT set_config($1, $2, true)", [name, value]);
    await session.query(sql, values);
    await session.query("ROLLBACK");
  } finally {
    await session.end();
  }
  return notices;
}

const plant = async (world, one) => {
  for (const statement of plantStatements(one)) await world.client.query(statement);
};

const MEMBER_SQL = "SELECT user_id FROM app.workspace_members WHERE workspace_id = $1 LIMIT 1";
const memberOf = async (world, workspace) => (await rows(world, MEMBER_SQL, [workspace]))[0].user_id;

// ---------------------------------------------------------------------------------------------------------------------
// Case 11: a burst over a backlog, one workspace holding most of it.

// The backlog's workspace, the burst's one with its channels, and the others with one each.
async function backlogWorld(world, sizes) {
  let number = FIRST_NUMBER;
  const workspace = (name) => world.newWorkspace(name, number++);
  const backlog = await workspace("stress backlog");
  const one = await workspace("stress burst");
  const channels = [one.channel];
  while (channels.length < sizes.channels) channels.push(await world.newChannel(one.workspace, number++));
  const others = [];
  while (others.length < sizes.others) others.push(await workspace(`stress burst ${others.length}`));
  const author = await memberOf(world, backlog.workspace);
  return { backlog, one: { workspace: one.workspace, channels }, others, author };
}

async function plantBurst(world, made, sizes) {
  const shares = burstShares(sizes);
  const targets = [
    ...shares.inOne.map((count, at) => ({
      workspace: made.one.workspace,
      channel: made.one.channels[at],
      count,
    })),
    ...shares.others.map((count, at) => ({ ...made.others[at], count })),
  ];
  for (const target of targets)
    await plant(world, { ...target, ...BURST_DAYS, author: made.author, labels: 0, marked: true });
}

const ENDED_SQL = `SELECT count(*) FILTER (WHERE state = 'published')::int AS published,
    count(*) FILTER (WHERE state = 'missed')::int AS missed, count(*) FILTER (WHERE state = 'failed')::int AS failed
  FROM app.operations WHERE workspace_id = ANY ($1::uuid[]) AND kind = 'publish'`;
const DELAY_SQL = `SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM first.at - $2::timestamptz))
    AS seconds
  FROM (SELECT operation_id, min(started_at) AS at FROM app.operation_attempts
    WHERE workspace_id = ANY ($1::uuid[]) GROUP BY operation_id) AS first`;
const MARKERS_SQL = `SELECT 'm-' || current_version_id AS marker FROM app.posts WHERE workspace_id = ANY ($1::uuid[])`;

/** How often the networks hold each marker of the burst: how many they hold at all, and which they hold twice. */
export function receipts(seen, markers) {
  const counts = new Map(markers.map((marker) => [marker, 0]));
  for (const { stored } of Object.values(seen))
    for (const { text } of stored) if (counts.has(text)) counts.set(text, counts.get(text) + 1);
  const held = [...counts].filter(([, count]) => count > 0);
  return { received: held.length, twice: held.filter(([, count]) => count > 1).map(([marker]) => marker) };
}

// Waits until every post of the burst has ended, however it ended, or the wait is over.
async function ended(world, workspaces, count) {
  let found;
  const deadline = Date.now() + BURST_WAIT_SECONDS * 1000;
  do {
    await world.sleep(5000);
    [found] = await rows(world, ENDED_SQL, [workspaces]);
  } while (found.published + found.missed + found.failed < count && Date.now() < deadline);
  return found;
}

const PLANTED_SQL = `SELECT count(*)::int AS future,
    count(*) FILTER (WHERE due_at <= now() + interval '5 minutes')::int AS due
  FROM app.post_variants WHERE workspace_id = $1`;

async function burstOverBacklog(world, evidence, made, sizes) {
  const { backlog, author } = made;
  await plant(world, { ...backlog, ...BACKLOG_DAYS, author, count: sizes.future, labels: 0 });
  const [planted] = await rows(world, PLANTED_SQL, [backlog.workspace]);
  const workspaces = [made.one.workspace, ...made.others.map((one) => one.workspace)];
  const [{ at: began }] = await rows(world, "SELECT clock_timestamp() AS at");
  await plantBurst(world, made, sizes);
  made.record = { workspaces, quiet: made.others.map((one) => one.workspace), began };
  const markers = (await rows(world, MARKERS_SQL, [workspaces])).map((one) => one.marker);
  evidence.planted = { future: planted.future, futureDue: planted.due, burst: markers.length };
  const states = await ended(world, workspaces, markers.length);
  const [delay] = await rows(world, DELAY_SQL, [workspaces, began]);
  const lines = burstLines(await rows(world, BURST_LINES_SQL, [workspaces]), began.getTime());
  evidence.burst = {
    ...states,
    ...receipts(await world.seen(), markers),
    lateP95Seconds: delay.seconds,
    lines,
  };
}

export const TICK_FAILED = "ledger tick step failed";

const stepsIn = (logs) =>
  logs
    .split("\n")
    .filter((line) => line.includes(TICK_FAILED))
    .map((line) => /"step":"([^"]*)"/.exec(line)?.[1] ?? "unnamed");

/** Each step of the ledger tick that the workers' log lines say failed, with how often, past the lines of `before`. */
export function failedSteps(logs, before = "") {
  const counts = {};
  for (const step of stepsIn(logs)) counts[step] = (counts[step] ?? 0) + 1;
  for (const step of stepsIn(before)) counts[step] -= 1;
  return Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0));
}

/**
 * Each channel's line of the burst: how long after it formed its last post left, and how long the network's rate needs
 * for that many. A line forms when its first post falls due, or when it was planted if that came later.
 */
export const burstLines = (found, planted) =>
  found.map(({ channel, provider, posts, first, last }) => ({
    channel,
    posts,
    lastSeconds: last === null ? null : (last - Math.max(first, planted)) / 1000,
    limitSeconds:
      posts * Math.max(...manifestOf(provider).rateLimits.map((one) => one.windowSeconds / one.max)),
  }));

const BURST_LINES_SQL = `SELECT v.channel_id AS channel, c.provider_id AS provider, count(*)::int AS posts,
    extract(epoch FROM min(o.due_at))::float8 * 1000 AS first,
    extract(epoch FROM max(sent.at))::float8 * 1000 AS last
  FROM app.operations o
  JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
  JOIN app.channels c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
  LEFT JOIN LATERAL (SELECT max(a.finished_at) AS at FROM app.operation_attempts a
    WHERE a.workspace_id = o.workspace_id AND a.operation_id = o.id AND a.step = 'commit') AS sent ON true
  WHERE o.workspace_id = ANY ($1::uuid[]) AND o.kind = 'publish' GROUP BY 1, 2 ORDER BY 1`;

// Read with the load stopped, which would otherwise keep posts open: whether the queue drained, and then, with nothing
// due, the plan of an admission that reads past the whole backlog to find that out.
async function afterBurst(world, evidence) {
  await sampleDrain(world, Date.now(), evidence.queue, { untilNoneWaits: true });
  await world.client.query("ANALYZE app.post_variants, app.posts");
  const providers = JSON.stringify({ discord: { margin_seconds: 300, lease_seconds: { publish: 60 } } });
  const job = { "app.principal_kind": "job", "app.job_purpose": "ledger" };
  const notices = await explained(world, job, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [
    providers,
  ]);
  evidence.admission = planOf(notices, "array_agg(s.id");
}

const WATCH_EVERY_MS = 500;

/**
 * Keeps one stream open while `work` runs, as somebody looking at the burst's workspace does: the server reads for the
 * live updates only while a stream is open. What the streams received is written into `record`.
 */
export async function watching({ sleep }, client, record, work) {
  let over = false;
  await client.tick(Date.now());
  const kept = (async () => {
    while (!over) {
      await sleep(WATCH_EVERY_MS);
      if (!over) await client.tick(Date.now());
    }
  })();
  try {
    await work();
  } finally {
    over = true;
    await kept;
    const open = client.stream?.state;
    Object.assign(record, {
      events: client.events + (open?.events ?? 0),
      resets: client.resets + (open?.resets ?? 0),
      reopened: client.ended,
    });
    client.stream?.close();
  }
}

export async function backlogPhase(run, world) {
  const sizes = run.scale.stressD;
  const asked = { future: sizes.future, burst: sizes.burst };
  const evidence = { case: 11, cuts: [], requests: [], queue: [], sizes: asked };
  await observing({ run, world }, "case-11", evidence, async () => {
    world.backlog = await backlogWorld(world, sizes);
    evidence.stream = {};
    const client = streamClient(world.backlog.one.workspace, world.helper);
    const burst = () => burstOverBacklog(world, evidence, world.backlog, sizes);
    const work = () => watching(world, client, evidence.stream, burst);
    const before = workerLogs(world);
    await disturbed(world, "case11", evidence, BACKLOG_CASE_SECONDS, work);
    await afterBurst(world, evidence);
    evidence.stepFailures = failedSteps(workerLogs(world), before);
    if (world.backlog.record) await recordBurst(run, world, world.backlog.record);
  });
  const { admission } = evidence;
  run.write("case-11-admission.txt", admission?.plan || `no plan\n${JSON.stringify(admission?.heads ?? [])}`);
  await concluded(run, "case-11", evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 16: pages of a long request log, then searches at once, each beside another person's reads.

const READERS = 4;
const READ_SECONDS = 30;
// A person's calls are limited to 1200 a minute, 20 a second.
const READS_A_SECOND = 15;
// 200 searches, which one person may make.
const SEARCHES = 20;
const SEARCH_ROUNDS = 10;
const SLOW_PAGE_MS = 1000;
const RARE = "0a000000-0000-7000-8000-000000000001";
const COMMON = "0a000000-0000-7000-8000-000000000002";

// Three calls of a rare caller, the oldest of all, and one server error in a thousand.
const LOG_SQL = `INSERT INTO app.api_request_log
    (at, workspace_id, principal_kind, principal_id, route, method, status, duration_ms, request_id)
  SELECT clock_timestamp() - n * interval '1 millisecond', $1, 'service',
    CASE WHEN n > $2::int - 3 THEN $3::uuid ELSE $4::uuid END, '/api/v1/workspaces/{workspace_id}/posts', 'GET',
    CASE WHEN n % 1000 = 0 THEN 500 ELSE 200 END, 5, 'stress-' || n
  FROM generate_series(1, $2::int) AS n`;
// The database keeps only the first kilobyte of a statement, so the list of posts is known by a column near its start.
const SEARCHING_SQL = `SELECT count(*)::int AS active FROM pg_stat_activity
  WHERE datname = 'shoutory' AND state = 'active' AND usename LIKE 'shoutory\\_%' AND query LIKE '%AS excerpt%'`;

const PAGES = [
  { filter: "a rare caller", query: `principal=${RARE}` },
  { filter: "server errors", query: "status=5xx" },
];

// One page as a member of the workspace reads it.
async function pageRead(world, workspace, { filter, query }, cookie) {
  const path = `/api/v1/workspaces/${workspace}/request-log?${query}&limit=50`;
  const answer = await exchange(world, { path, headers: { cookie } });
  const found = answer.status === 200 ? JSON.parse(answer.text).data.length : 0;
  return { filter, status: answer.status, rows: found, ms: answer.ms };
}

const PROBE_REST_MS = 250;

// Another person's read four times a second while `work` runs. Not a list of posts, which would be counted as a search.
export async function besideProbe(world, other, evidence, work) {
  const over = { done: false };
  const path = "/api/v1/workspaces?limit=50";
  const probes = [];
  const reading = async () => {
    while (!over.done) {
      probes.push(await exchange(world, { path, headers: { cookie: other.cookie } }));
      await world.sleep(PROBE_REST_MS);
    }
  };
  const probing = awaitedLater(reading());
  try {
    await work();
  } finally {
    over.done = true;
    await probing;
  }
  evidence.requests.push(...unanswered("probe", probes));
  return probes;
}

// An answer that is not the page or the posts fails a row; one that never came is among the unanswered requests.
function noted(evidence, what, answers) {
  evidence.requests.push(...unanswered(what, answers));
  const refused = answers.filter((one) => one.status > 0 && one.status !== 200);
  evidence.refused.push(...refused.map(({ status }) => ({ what, status })));
}

// One reader for each cookie, so that no person is near their own limit and the pages are what is measured.
export async function filteredReads(world, workspace, evidence, cookies, seconds = READ_SECONDS) {
  for (const page of PAGES) evidence.pages.push(await pageRead(world, workspace, page, cookies[0]));
  const until = Date.now() + seconds * 1000;
  const answers = [];
  const reader = async (cookie, at) => {
    while (Date.now() < until) {
      const began = Date.now();
      answers.push(await pageRead(world, workspace, PAGES[at % PAGES.length], cookie));
      await world.sleep(Math.max(0, 1000 / READS_A_SECOND - (Date.now() - began)));
    }
  };
  await Promise.all(cookies.map(reader));
  noted(evidence, "log page", answers);
}

export async function searchesAtOnce(world, workspace, evidence, cookie) {
  const path = `/api/v1/workspaces/${workspace}/posts?q=nothing-holds-this&limit=50`;
  const answers = [];
  const over = { done: false };
  const counting = async () => {
    while (!over.done) {
      const [{ active }] = await rows(world, SEARCHING_SQL);
      evidence.searches.active = Math.max(evidence.searches.active, active);
      await world.sleep(20);
    }
  };
  const watching = awaitedLater(counting());
  try {
    for (let round = 0; round < SEARCH_ROUNDS; round += 1) {
      const search = () => exchange(world, { path, headers: { cookie } });
      answers.push(...(await Promise.all(Array.from({ length: SEARCHES }, search))));
    }
  } finally {
    over.done = true;
    await watching;
  }
  evidence.searches.asked = answers.length;
  evidence.searches.answered = answers.filter((one) => one.status === 200).length;
  evidence.searches.p95Ms = summary(answers.map((one) => one.ms))?.p95 ?? null;
  noted(evidence, "search", answers);
}

// Members of the workspace who have made no call but their sign-in: one that searches and the readers.
async function readingPeople(world, workspace) {
  const [searcher, ...readers] = await seedPeople({
    client: world.client,
    url: APP_URL,
    origin: world.origin,
    label: "stress-reader",
    count: READERS + 1,
    workspaces: [workspace],
  });
  return { searcher: searcher.cookie, readers: readers.map((one) => one.cookie) };
}

async function probeFigures(world, evidence) {
  const other = await principal(world, "stress reader", 0, "198.18.0.4");
  const { workspace } = world.backlog.backlog;
  const people = await readingPeople(world, workspace);
  const probes = await besideProbe(world, other, evidence, async () => {
    await filteredReads(world, workspace, evidence, people.readers);
    await searchesAtOnce(world, workspace, evidence, people.searcher);
  });
  const answered = probes.filter((one) => one.status === 200);
  evidence.probe = {
    answered: answered.length,
    failed: probes.length - answered.length,
    p95Ms: summary(answered.map((one) => one.ms))?.p95 ?? null,
  };
}

// The plan of each page that took over a second, for the index it may need.
async function slowPlans(run, world, evidence) {
  const { workspace } = world.backlog.backlog;
  const person = {
    "app.principal_kind": "user",
    "app.principal_id": world.backlog.author,
    "app.workspace_ids": `{${workspace}}`,
  };
  const asked = { "a rare caller": [RARE, null], "server errors": [null, "5xx"] };
  for (const page of evidence.pages.filter((one) => one.ms > SLOW_PAGE_MS)) {
    const sql = "SELECT * FROM app.request_log_list($1, $2, $3, 50, NULL, NULL)";
    const notices = await explained(world, person, sql, [workspace, ...asked[page.filter]]);
    const { ms, plan, heads } = planOf(notices, "FROM app.api_request_log");
    const shown = plan || `no plan\n${JSON.stringify(heads)}`;
    run.write(`case-16-plan ${page.filter}.txt`, `page ${page.ms} ms, statement ${ms} ms\n${shown}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 17: a removed workspace full of published posts is purged by the worker's own jobs.

const AGE = "interval '60 days'";
// The workspaces of this case, past the numbers of its removed ones.
const KEEPER = 950;
// What a workspace of published posts holds, as the ledger would have left it long ago.
const SETTLE_SQL = [
  `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect, due_at,
      lateness_deadline, idempotency_marker, requested_by, last_actor, attempt_count, external_id, created_at, updated_at,
      settled_at)
    SELECT v.workspace_id, v.id, v.channel_id, 'discord', 'publish.discord', 'publish', 'published', 'confirmed', t.at,
      t.at + interval '15 minutes', 'stress-' || v.id, $2, 'W', 1, 'stress-' || v.id, t.at, t.at, t.at
    FROM app.post_variants AS v, (SELECT now() - ${AGE} AS at) AS t WHERE v.workspace_id = $1`,
  `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, started_at,
      effect_started_at, finished_at, http_status, effect)
    SELECT workspace_id, id, 1, 'commit', 0, created_at, created_at, created_at, 200, 'confirmed'
    FROM app.operations WHERE workspace_id = $1 AND requested_by = $2`,
  `UPDATE app.post_variants SET schedule_state = 'settled', due_at = now() - ${AGE} WHERE workspace_id = $1
    AND $2::uuid IS NOT NULL`,
  `UPDATE app.posts SET status = 'published', first_due_at = now() - ${AGE}, created_at = now() - ${AGE}
    WHERE workspace_id = $1 AND $2::uuid IS NOT NULL`,
];
const REMOVE_SQL =
  "UPDATE app.workspaces SET deletion_requested_at = now() - interval '31 days' WHERE id = $1";
// pg-boss takes a job from any writer of its table: the queue's own settings are copied onto it.
const START_PURGES = `INSERT INTO pgboss.job (name, data, retry_limit, expire_seconds, policy)
  SELECT q.name, '{}'::jsonb, q.retry_limit, q.expire_seconds, q.policy FROM pgboss.queue AS q
  WHERE q.name IN ('purge_expired', 'purge') AND NOT EXISTS (SELECT 1 FROM pgboss.job AS j
    WHERE j.name = q.name AND j.state IN ('created', 'retry', 'active'))`;
const PURGED_TABLES = ["posts", "post_variants", "post_versions", "operations", "operation_attempts"];
const CANCELLED = /canceling statement due to statement timeout|"(?:code|errorCode)":"57014"/;

const counted = async (world, workspace) => {
  const found = {};
  for (const table of PURGED_TABLES) {
    const sql = `SELECT count(*)::int AS n FROM app.${table} WHERE workspace_id = $1`;
    found[table] = (await rows(world, sql, [workspace]))[0].n;
  }
  return found;
};

// The lines of the logs that say a statement was cancelled, since `from`.
export const cancelledIn = (logs, from) =>
  logs
    .split("\n")
    .filter((line) => CANCELLED.test(line) && Date.parse(writtenAt(line)) >= from)
    .map((line) => line.slice(0, 400));

// A line of the database's JSON log names its time itself; `docker logs` puts the time before any other line.
const writtenAt = (line) => /^\{"timestamp":"([^"]*)"/.exec(line)?.[1] ?? line.split(" ")[0];

// The database's log collector keeps its errors in files, which `docker logs` does not hold.
const CANCELLED_LINES = `grep -h '"message":"canceling statement due to statement timeout"' "$PGDATA"/log/*.json 2>/dev/null; true`;

const said = (line) => process.stderr.write(`case-17 ${line}\n`);
const saidOf = (who) => (line) => said(`${who}: ${line}`);
const secondsSince = (began) => Math.round((Date.now() - began) / 1000);

// The ledger's own guards take only the moves it makes, so these rows are written past them.
// What was planted and how long it took is the run's figure of the machine's own speed.
async function writtenPastGuards(world, statements, who) {
  const done = await planted(world, statements, { replica: true, log: saidOf(who) });
  if (!world.planting) return;
  world.planting.rows += done.rows;
  world.planting.seconds += done.seconds;
}

// A workspace of `posts` published posts, each with its settled operation and attempt.
export async function settledWorkspace(world, name, number, posts, who) {
  const made = await world.newWorkspace(name, number);
  const author = await memberOf(world, made.workspace);
  const target = { ...made, ...BACKLOG_DAYS, author, count: posts, labels: 0 };
  const inBatches = plantStatements(target).map((sql, at) => {
    const rows = Math.min(PLANT_BATCH, posts - at * PLANT_BATCH);
    return [sql, undefined, { name: "app.posts", rows }];
  });
  // Past the triggers, so that no event waits: those of posts published long ago were sent long ago.
  await writtenPastGuards(world, inBatches, who);
  const settled = SETTLE_SQL.map((sql) => [sql, [made.workspace, author], writes(sql, posts)]);
  await writtenPastGuards(world, settled, who);
  return { workspace: made.workspace, author };
}

export const cancelledSince = (world, began) => [
  ...["shoutory", "worker", "postgres"].flatMap((service) =>
    containers(world, service).flatMap((id) => cancelledIn(world.logsOfBoth(id), began)),
  ),
  ...containers(world, "postgres").flatMap((id) =>
    cancelledIn(String(world.docker("exec", id, "sh", "-c", CANCELLED_LINES)), began),
  ),
];

// Plants the expired rows, starts the purges until none of them is left or the wait is over, and notes each table as it
// goes, so a case that runs out of time still says how far each one got.
async function expiredPurge(world, evidence, sizes) {
  const size = sizes.expired;
  const who = "expired rows";
  const keeper = await settledWorkspace(world, "stress expired", KEEPER, 2 * operationsFor(size), who);
  await writtenPastGuards(world, expiredStatements(keeper, size), who);
  await world.client.query(`ANALYZE ${EXPIRED_TABLES.map((table) => `app.${table}`).join(", ")}`);
  const looks = [{ at: Date.now(), counts: await expiredCounts(world, keeper.workspace) }];
  const planted = looks[0].counts;
  const due = await expiredDue(world, keeper.workspace);
  const began = await dbNow(world);
  const deadline = Date.now() + sizes.expiredSeconds * 1000;
  let left = planted;
  const gone = new Set();
  while (EXPIRED_TABLES.some((table) => left[table] > planted[table] - due[table]) && Date.now() < deadline) {
    await world.client.query(START_PURGES);
    await world.sleep(5000);
    left = await expiredCounts(world, keeper.workspace);
    looks.push({ at: Date.now(), counts: left });
    const seconds = tableSeconds(looks, due);
    for (const table of EXPIRED_TABLES) {
      const found = { planted: planted[table], due: due[table], left: left[table], seconds: seconds[table] };
      evidence.expired.tables[table] = found;
      if (found.seconds !== null && !gone.has(table)) {
        gone.add(table);
        said(`purge of app.${table}: ${found.due} expired rows gone in ${found.seconds} s`);
      }
    }
  }
  for (const table of EXPIRED_TABLES.filter((one) => !gone.has(one))) {
    const expired = left[table] - (planted[table] - due[table]);
    said(`purge of app.${table}: ${expired} expired rows left after ${secondsSince(looks[0].at)} s`);
  }
  evidence.purge.cancelled.push(...cancelledSince(world, began));
}

// Starts both purges and starts them again each time a run ends with rows left, until the workspace is gone.
async function purgedAway(world, workspace, seconds) {
  const deadline = Date.now() + seconds * 1000;
  const there = async () =>
    (await rows(world, "SELECT 1 FROM app.workspaces WHERE id = $1", [workspace])).length > 0;
  while ((await there()) && Date.now() < deadline) {
    await world.client.query(START_PURGES);
    await world.sleep(5000);
  }
  return !(await there());
}

// Adds one removed workspace's counts to the case's, which are over all of them.
function addCounts(tables, before, after) {
  for (const table of PURGED_TABLES) {
    const sum = tables[table] ?? { before: 0, after: 0 };
    tables[table] = { before: sum.before + before[table], after: sum.after + after[table] };
  }
}

// One workspace of published posts, removed and then purged; its counts are added to the case's.
async function removedPurge({ run, world }, sizes, at, purge) {
  const posts = sizes.purge[at];
  const number = FIRST_NUMBER + 900 + at;
  const who = `removed workspace ${at + 1}`;
  const { workspace } = await settledWorkspace(world, `stress removed ${number}`, number, posts, who);
  await writtenPastGuards(world, [[REMOVE_SQL, [workspace], writes(REMOVE_SQL, 1)]], who);
  const before = await counted(world, workspace);
  await recordWaiting(run, world, `before ${who}`);
  const began = await dbNow(world);
  const startedAt = Date.now();
  const gone = await purgedAway(world, workspace, sizes.purgeSeconds);
  const outcome = gone ? "purged in" : "still there after";
  said(`${who}: ${posts} posts ${outcome} ${secondsSince(startedAt)} s`);
  addCounts(purge.tables, before, await counted(world, workspace));
  purge.workspaceGone = gone && (at === 0 || purge.workspaceGone);
  purge.seconds += Math.round(((await dbNow(world)) - began) / 1000);
  purge.cancelled.push(...cancelledSince(world, began));
  await recordWaiting(run, world, `after ${who}`);
}

export async function purgePhase(run, world) {
  const sizes = run.scale.stressD;
  const evidence = {
    case: 17,
    cuts: [],
    requests: [],
    load: { scenarios: {} },
    sizes: { posts: sizes.purge[0], expired: sizes.expired },
    expired: { tables: {} },
  };
  const purge = { tables: {}, cancelled: [], workspaceGone: false, seconds: 0 };
  evidence.purge = purge;
  await observing({ run, world }, "case-17", evidence, async () => {
    await expiredPurge(world, evidence, sizes);
    for (const at of sizes.purge.keys()) await removedPurge({ run, world }, sizes, at, purge);
  });
  await concluded(run, "case-17", evidence);
}

export async function longReadsPhase(run, world) {
  const sizes = run.scale.stressD;
  const evidence = {
    case: 16,
    cuts: [],
    requests: [],
    load: { scenarios: {} },
    sizes: { log: sizes.log },
    pages: [],
    refused: [],
    searches: { asked: 0, answered: 0, active: 0, p95Ms: null },
  };
  await observing({ run, world }, "case-16", evidence, async () => {
    if (!world.backlog) throw new Error("the workspace of the backlog case was not made");
    const { workspace } = world.backlog.backlog;
    await world.client.query(LOG_SQL, [workspace, sizes.log, RARE, COMMON]);
    await world.client.query("ANALYZE app.api_request_log");
    const counted = "SELECT count(*)::int AS n FROM app.api_request_log WHERE workspace_id = $1";
    evidence.logRows = (await rows(world, counted, [workspace]))[0].n;
    await probeFigures(world, evidence);
    await slowPlans(run, world, evidence);
  });
  await concluded(run, "case-16", evidence);
}
