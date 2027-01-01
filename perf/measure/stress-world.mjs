// What the stress cases of every run share: the stack's containers, the steady load, the clients of the harness, the
// marked posts, and how a case's evidence is written and judged. Everything a case reaches outside itself (the database,
// the simulators, Docker, the API, k6, the clock's waits) comes from `world`.
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { APP_URL } from "../baseline/api-latency.mjs";
import { databaseErrors, readErrorsScript } from "./database-log.mjs";
import { maxVusFor } from "./k6.mjs";
import { LATE, withinDeadline } from "./phases.mjs";
import { judge, WORKER_COPIES } from "./stress.mjs";
import { alongside, finish, sampleDrain } from "./trouble.mjs";

// New sessions a second: low enough that the stack is steady, so what a case sees is the fault's doing.
const RATES = { browsing: 4, publishing: 1 };
const STAGE_SECONDS = 10;
export const ANSWER_WAIT_MS = 40_000;
export const RETRY_FOR_MS = 90_000;
// A case's fault begins after its load has had the windows that must be steady, and k6 the time to start.
export const STEADY_MS = 60_000;
export const AFTER_FAULT_SECONDS = 90;
/** What a world holds of the stack's public address: `/mcp` and the API answer only under that name. */
export const publicName = (origin) => ({ origin, publicHost: new URL(origin).host });
export const APIS = [
  { name: "api-1", service: "shoutory" },
  { name: "api-2", service: "shoutory2" },
];
const STILL_DUE = new Set(["pending", "claimed", "processing", "dispatching", "retry_wait", "scheduled"]);
export const OPEN_OVER_A_MINUTE = `SELECT count(*) FROM app.operations
  WHERE state IN ('pending', 'claimed', 'processing', 'dispatching', 'retry_wait')
    AND due_at < clock_timestamp() - interval '60 seconds'
    AND NOT (state = 'retry_wait' AND next_attempt_at > clock_timestamp())`;

// The post that carries each marker in any of its versions, and where its publication stands.
export const MARKED_POSTS_SQL = `WITH held AS (
    SELECT DISTINCT v.workspace_id, v.post_id, found.parts[1] AS marker
      FROM app.post_versions v
      CROSS JOIN LATERAL regexp_matches(v.snapshot::text, 'm-[0-9a-f]{8}-[0-9a-f-]{27}', 'g') AS found(parts))
  SELECT m.marker, p.id AS post, coalesce(last.state, p.status) AS state
  FROM unnest($1::text[]) AS m(marker)
  JOIN held ON held.marker = m.marker
  JOIN app.posts p ON p.workspace_id = held.workspace_id AND p.id = held.post_id
  LEFT JOIN LATERAL (SELECT o.state FROM app.operations o
    JOIN app.post_variants pv ON pv.workspace_id = o.workspace_id AND pv.id = o.variant_id
    WHERE pv.workspace_id = p.workspace_id AND pv.post_id = p.id AND o.kind = 'publish'
    ORDER BY o.id DESC LIMIT 1) AS last ON true`;

// ---------------------------------------------------------------------------------------------------------------------
// The stack.

export const containers = (world, service) =>
  world
    .docker(
      "ps",
      "-aq",
      "--filter",
      `label=com.docker.compose.project=${world.stack.project}`,
      "--filter",
      `label=com.docker.compose.service=${service}`,
    )
    .split("\n")
    .filter(Boolean)
    .sort();

const inspect = (world, id, format) => world.docker("inspect", "-f", format, id);

/** Runs a script in a container of the app, whose image has no shell, only its own node. */
export const inNode = (world, id, script) => world.docker("exec", id, "/nodejs/bin/node", "-e", script);
export const addressOf = (world, id) =>
  inspect(world, id, "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}");
export const startedAt = (world, id) => inspect(world, id, "{{.State.StartedAt}}");
export const apiOf = (world, one) => containers(world, one.service)[0];

export const workersOf = (world) =>
  containers(world, "worker").map((id, at) => ({ name: `worker-${at + 1}`, id }));

/** What every worker has logged, those that were stopped or killed and started again included. */
export const workerLogs = (world) =>
  containers(world, "worker")
    .map((id) => world.logsOfBoth(id))
    .join("\n");

/** Whether the balancer holds each copy healthy (1) or not (0), from its metrics, by the copy's service. */
export const gaugesOf = (metrics) =>
  Object.fromEntries(
    [...metrics.matchAll(/^caddy_reverse_proxy_upstreams_healthy\{upstream="([^:"]+):\d+"\} (\d)/gm)].map(
      ([, service, value]) => [service, Number(value)],
    ),
  );

export const balancer = (world) =>
  gaugesOf(
    world.docker("exec", containers(world, "caddy")[0], "wget", "-qO-", "http://127.0.0.1:2019/metrics"),
  );

export const rows = async (world, sql, values) => (await world.client.query(sql, values)).rows;
export const dbNow = async (world) => (await rows(world, "SELECT clock_timestamp() AS at"))[0].at.getTime();

/** Asks `check` once a second until it answers, for at most `seconds`. */
export const until = async (world, check, what, seconds) => {
  for (let left = seconds; left > 0; left -= 1) {
    const found = await check();
    if (found) return found;
    await world.sleep(1000);
  }
  throw new Error(`${what} did not happen in ${seconds} s`);
};

/** A `docker logs` run's text; a read that failed, or was cut at its buffer, is an error and not a shorter log. */
export function logOf({ status, stdout, stderr, error }) {
  if (error || status !== 0)
    throw new Error(`docker logs failed: ${error?.code ?? stderr.trim().slice(-200)}`);
  return stdout;
}

// The app logs the whole URL, and counts by its path.
const isCounted = (url) => {
  const { pathname } = new URL(url, "http://relative.invalid");
  return pathname.startsWith("/api/") || pathname === "/mcp";
};

/** The times, in ms, of the requests a copy's log says it answered and counted: the API's and the agents'. */
export function requestTimes(log) {
  return log.split("\n").flatMap((line) => {
    const [, at, json] = /^(\S+) (\{.*\})\s*$/.exec(line) ?? [];
    if (!json) return [];
    const { msg, path } = JSON.parse(json);
    return msg === "request" && isCounted(path) ? [Date.parse(at)] : [];
  });
}

/** Each api copy's requests answered in a span of this computer's clock. */
export function apiAnswers(world, from, to) {
  return Object.fromEntries(
    APIS.map((one) => [
      one.name,
      requestTimes(world.logsOf(apiOf(world, one))).filter((at) => at >= from && at <= to).length,
    ]),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The load, and the clients of the harness.

const fixedStages = (rate, seconds) =>
  Array.from({ length: Math.ceil(seconds / STAGE_SECONDS) }, () => ({
    duration: `${STAGE_SECONDS}s`,
    target: rate,
  }));

/** Browsing and publishing at a fixed rate for `seconds`, each with its own figures. */
export const steadyPlan = (seconds) =>
  Object.fromEntries(
    Object.entries(RATES).map(([name, rate]) => {
      const stages = fixedStages(rate, seconds);
      return [name, { stages, totals: stages.map(() => rate), maxVus: maxVusFor(name, rate) }];
    }),
  );

// The time a case has, once told that its own is over, to stop its load and write what it saw.
export const WIND_DOWN_MS = 120_000;

// The wait of the case that asks. A case cut short works on: with a wait of its own it meets its own clock, never that
// of a later case.
const caseWait = new AsyncLocalStorage();

function answerByCase(world) {
  if (Object.getOwnPropertyDescriptor(world, "sleep").get) return;
  const { sleep } = world;
  Object.defineProperty(world, "sleep", { get: () => caseWait.getStore() ?? sleep });
}

/**
 * Runs a case whose waits end, and fail, a wind-down before the phase's deadline. Every loop of a case waits, so the case
 * is over, its evidence written and its load stopped, before the next one starts.
 */
export async function untilDeadline(world, deadline, work) {
  answerByCase(world);
  const { sleep } = world;
  const over = deadline - WIND_DOWN_MS;
  const bounded = async (ms) => {
    await sleep(Math.max(0, Math.min(ms, over - Date.now())));
    if (Date.now() >= over) throw new Error("the case's time is over");
  };
  world.deadline = over;
  try {
    return await caseWait.run(bounded, work);
  } finally {
    delete world.deadline;
  }
}

/**
 * The load beside what a case does to the stack; neither is left running when the other fails. With `stopAfterSeconds` the
 * load ends that long after the work, however much of its `seconds` are left, so a long wait need not be guessed.
 */
export async function underLoad(
  world,
  name,
  seconds,
  disturb,
  { stopAfterSeconds, plan = steadyPlan(seconds) } = {},
) {
  let stopAt = Number.POSITIVE_INFINITY;
  const work = async () => {
    await disturb();
    if (stopAfterSeconds !== undefined) stopAt = Date.now() + stopAfterSeconds * 1000;
  };
  const [load] = await alongside(world, name, [
    world.k6Invoke({
      scenario: name,
      plan,
      abort: false,
      logFailed: true,
      shouldStop: async () => Date.now() >= Math.min(stopAt, world.deadline ?? stopAt),
    }),
    work(),
  ]);
  if (!Number.isFinite(load.startedAt)) throw new Error(`k6 start time missing from the ${name} result`);
  return load;
}

export const onLoadClock = (load, time) => (time - load.startedAt) / 1000;

const RETRIED = new Set([0, 502, 503, 504]);

/** One request of the harness, noted with what it answered; a request with no answer at all has status 0. */
export async function request(world, seen, org, { what, method, path, body, key, etag }) {
  const began = Date.now();
  let status = 0;
  let text = "";
  let version = null;
  try {
    const answer = await fetch(`${APP_URL}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        origin: world.origin,
        "x-shoutory-client": "web",
        cookie: org.cookie,
        ...(key ? { "idempotency-key": key } : {}),
        ...(etag ? { "if-match": etag } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(ANSWER_WAIT_MS),
    });
    status = answer.status;
    version = answer.headers.get("etag");
    text = await answer.text();
  } catch {
    // Status 0 is the finding: the case's rules say when it is allowed.
  }
  const noted = { what, status, ms: Date.now() - began, cut: seen.cut };
  seen.requests.push(noted);
  seen.answers.push({ org: org.name, text });
  return { status, etag: version, data: status >= 200 && status < 300 ? JSON.parse(text).data : null, noted };
}

// A request sent again, with the same key, until a copy answers it.
async function answered(world, seen, org, one) {
  const tries = [];
  const stop = Date.now() + RETRY_FOR_MS;
  for (;;) {
    const answer = await request(world, seen, org, one);
    tries.push(answer.noted);
    if (!RETRIED.has(answer.status)) {
      for (const earlier of tries) earlier.retried = true;
      return answer;
    }
    if (Date.now() > stop) return answer;
    await world.sleep(1000);
  }
}

export const postsPath = (target) => `/api/v1/workspaces/${target.workspace}/posts`;
export const draftOf = (target, text) => ({
  draft: {
    variants: [
      {
        channel_id: target.channel,
        locale: null,
        post_type: "text",
        text,
        parts: [],
        settings: {},
        media: [],
      },
    ],
  },
});

export async function createMarked(world, seen, org) {
  const marker = `m-${randomUUID()}`;
  const sent = { marker, org: org.name, accepted: false };
  seen.sent.push(sent);
  const made = await answered(world, seen, org, {
    what: "create a post",
    method: "POST",
    path: postsPath(org.target),
    body: draftOf(org.target, `marked ${marker}`),
    key: randomUUID(),
  });
  if (made.data) seen.ids[org.name].push(made.data.id);
  return { sent, post: made.data?.id, version: made.data?.version_id, etag: made.etag };
}

export async function publishMarked(world, seen, org) {
  const { sent, post, version } = await createMarked(world, seen, org);
  if (!post) return;
  const done = await answered(world, seen, org, {
    what: "publish a post",
    method: "POST",
    path: `${postsPath(org.target)}/${post}/publish`,
    body: {},
    key: randomUUID(),
    etag: `"${version}"`,
  });
  sent.accepted = done.data !== null;
}

/** A promise to await later: with no handler on it until then, its failure ends the whole process. */
export const awaitedLater = (promise) => {
  promise.catch(() => undefined);
  return promise;
};

// The share of a channel's limit the leak check's own publishing may use; the rest is for the posts of the case.
const LEAK_SHARE = 0.75;

// A provider's manifest. A child Node reads it from source: the harness builds no package.
export function manifestOf(network) {
  const manifest = new URL(`../../packages/providers/${network}/src/manifest.ts`, import.meta.url);
  const read = `const found = await import("${manifest}");
    process.stdout.write(JSON.stringify(Object.values(found)[0]));`;
  const flags = ["--conditions=@shoutory/source", "--input-type=module", "-e", read];
  return JSON.parse(execFileSync(process.execPath, flags, { encoding: "utf8" }));
}

/** The commits to a provider that can be in flight at once: its manifest's concurrency on every worker. */
export const commitSenders = (network) => manifestOf(network).concurrency * WORKER_COPIES;

/** How long an organization of the leak check waits between its posts: under its channel's limits, a second at least. */
export function publishEveryMs(network) {
  const { rateLimits } = manifestOf(network);
  const slowest = Math.max(...rateLimits.map((one) => (one.windowSeconds * 1000) / one.max));
  return Math.max(1000, Math.ceil(slowest / LEAK_SHARE));
}

/** Each organization of the leak check publishes a marked post at its own pace until `body` ends. */
export async function publishing(world, seen, body) {
  let over = false;
  const loop = async (org) => {
    while (!over) {
      const tick = Date.now();
      await publishMarked(world, seen, org);
      await world.sleep(Math.max(0, org.everyMs - (Date.now() - tick)));
    }
  };
  const loops = world.leak.map((org) => awaitedLater(loop(org)));
  try {
    return await body();
  } finally {
    over = true;
    await Promise.all(loops);
  }
}

export const REACH_SECONDS = 60;
export const IN_FLIGHT_SECONDS = 30;

/**
 * Publishes a marked post and answers the operation whose commit is in flight, with the worker that sent it. The caller
 * holds that network's commits first, or the operation is over before it is read.
 */
export async function heldCommit(world, seen, org) {
  await publishMarked(world, seen, org);
  // The gate's own count: the simulator counts a request only once it is let through.
  await until(
    world,
    async () => (await world.control({ do: "state" })).discord.held > 0,
    "a commit reaching the network",
    REACH_SECONDS,
  );
  return until(
    world,
    async () => {
      const [found] = await rows(
        world,
        `SELECT o.id, o.fencing_token, o.lease_expires_at, host(n.client) AS client FROM app.operations o
           JOIN public.perf_writes n ON n.operation_id = o.id AND n.state = 'dispatching'
           WHERE o.workspace_id = $1 AND o.state = 'dispatching' ORDER BY n.at DESC LIMIT 1`,
        [org.target.workspace],
      );
      return found;
    },
    "a commit in flight",
    IN_FLIGHT_SECONDS,
  );
}

export const startOf = (world) => ({
  cut: false,
  requests: [],
  answers: [],
  sent: [],
  ids: Object.fromEntries(world.leak.map((org) => [org.name, [org.target.workspace, org.target.channel]])),
});

/**
 * Every marked text the simulators hold, on any network, with the organization of the leak check whose channel it arrived
 * on. A channel of neither is named as itself, so the leak rule sees it.
 */
export const receivedOf = (seen, leak) =>
  Object.entries(seen).flatMap(([network, { stored, channels }]) =>
    stored
      .filter((one) => /m-[0-9a-f-]{36}/.test(one.text))
      .map((one) => {
        const address = channels?.[one.externalId];
        const owner = leak.find((org) => org.network === network && org.address === address);
        return { org: owner?.name ?? `${network} channel ${address ?? "unknown"}`, text: one.text };
      }),
  );

/** What the markers, the networks and the queue say once the load is over and no post is new. */
export async function aftermath(world, seen) {
  const queue = [];
  await sampleDrain(world, Date.now(), queue, { untilNoneWaits: true });
  for (const org of world.leak)
    await request(world, seen, org, { what: "list posts", method: "GET", path: postsPath(org.target) });
  const posts = await rows(world, MARKED_POSTS_SQL, [seen.sent.map((one) => one.marker)]);
  const stored = await world.seen();
  return {
    sent: seen.sent,
    ids: seen.ids,
    requests: seen.requests,
    answers: seen.answers,
    queue,
    posts: posts.map((one) => ({
      ...one,
      state: STILL_DUE.has(one.state) ? "due" : one.state,
    })),
    received: receivedOf(stored, world.leak),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The evidence and the verdict.

/** Writes what the case saw, then judges it: a case not judged, or one that broke a guarantee, fails its phase. */
export async function concluded(run, name, evidence, extra = async () => []) {
  run.write(`${name}-observed.json`, { ...evidence, answers: evidence.answers?.length });
  const judged = judge(evidence);
  finish(run, name, [...judged, ...(await extra())], {});
  const held = judged.find((one) => one.notRun);
  if (held) throw new Error(`${name} was not run: ${held.notRun}`);
}

const tallied = (requests) => {
  const counts = {};
  for (const { what, status } of requests) {
    const key = `${what} ${status}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
};

const QUEUE_WAIT_MS = 600_000;
const QUEUE_POLL_MS = 5000;
const DUE_AND_UNSENT = `SELECT count(*) FROM app.operations
  WHERE state IN ('pending', 'claimed', 'processing', 'dispatching', 'retry_wait') AND due_at <= clock_timestamp()`;

// A case before this one can leave a queue behind, which the judge would take for this case not starting steady.
async function emptyQueue(world) {
  const began = Date.now();
  for (;;) {
    const left = Number((await rows(world, DUE_AND_UNSENT))[0].count);
    const waited = Date.now() - began;
    if (left === 0 || waited >= QUEUE_WAIT_MS) return { seconds: Math.round(waited / 1000), left };
    await world.sleep(QUEUE_POLL_MS);
  }
}

// The collector writes in a process of its own, so the last line can be a moment behind.
const MARK_READS = 10;
const MARK_WAIT_MS = 500;
const MARK_ASK_MS = 5000;

// Has the database log a line of the harness's own. LOG is written at the default `log_min_messages` (WARNING), where it
// ranks above ERROR: https://www.postgresql.org/docs/18/runtime-config-logging.html#GUC-LOG-MIN-MESSAGES and
// https://www.postgresql.org/docs/18/plpgsql-errors-and-messages.html
async function markEnd(world, name) {
  const mark = `harness: end of ${name} ${randomUUID().slice(0, 8)}`;
  const text = `DO $$ BEGIN RAISE LOG '${mark}'; END $$`;
  try {
    await world.client.query({ text, query_timeout: MARK_ASK_MS });
    return { mark };
  } catch (error) {
    // The case's own end stands; its file says why the line was never asked for.
    return { mark, unasked: error.message };
  }
}

// Reads until the harness's line is there, for a few seconds at most; once, where the line was never asked for.
async function readToMark(world, from, { mark, unasked }) {
  const [id] = containers(world, "postgres");
  for (let read = 1; ; read += 1) {
    const carried = world.docker("exec", id, "sh", "-c", readErrorsScript(from, mark));
    const found = databaseErrors(String(carried), world.logsOfBoth(id), from, mark);
    if (found.readToEnd || unasked || read === MARK_READS) return { ...found, ...(unasked && { unasked }) };
    await world.sleep(MARK_WAIT_MS);
  }
}

async function keepDatabaseErrors({ run, world, evidence }, name, from) {
  const asked = await markEnd(world, name);
  let found;
  try {
    found = await readToMark(world, from, asked);
  } catch (error) {
    // The case's own end matters more than these lines, so the file says why it has none.
    const note = "the log could not be read";
    found = { note, unread: error.message, readToEnd: false, records: [], left: 0 };
  }
  evidence.databaseErrors = {
    lines: found.read?.lines ?? 0,
    records: found.records.length + found.left,
    output: found.output?.length ?? 0,
    readToEnd: found.readToEnd,
  };
  run.write(`${name}-database-errors.json`, found);
}

// What a case keeps of its phase's time to write down what it saw: a case that is still at work then is stopped there.
const WRITING_MS = 60_000;

// The work of a case, or the error of one whose time ran out. A run outside a phase has no deadline.
async function beforeItsEnd(work, phaseDeadline) {
  if (phaseDeadline === undefined) return work();
  if ((await withinDeadline(work(), phaseDeadline - WRITING_MS)) === LATE)
    throw new Error("the case's time ran out before its work ended");
}

/**
 * Starts a case on an empty queue, or as empty as ten minutes make it, and fills `evidence` as far as the work gets, so a
 * case that stops half way, by an error or by its time, still says what it saw.
 */
export async function observing({ run, seen, world }, name, evidence, work) {
  const began = Date.now();
  try {
    await beforeItsEnd(async () => {
      evidence.queueWait = await emptyQueue(world);
      await work();
    }, run.phaseDeadline);
  } catch (error) {
    const stopped = { ...evidence, answers: evidence.answers?.length, failed: error.message };
    // What was gathered beside the evidence, as counts: the lists can run to thousands.
    if (seen) {
      const accepted = seen.sent.filter((one) => one.accepted).length;
      stopped.requests = tallied(seen.requests);
      stopped.sent = { made: seen.sent.length, accepted };
      stopped.answers = seen.answers.length;
    }
    run.write(`${name}-observed.json`, stopped);
    throw error;
  } finally {
    await keepDatabaseErrors({ run, world, evidence }, name, began);
  }
}
