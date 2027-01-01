// The phases of the guarantees suite, run against the stack with the API and the worker as two services: a burst of posts
// all due in one minute, load while the worker is killed and the database restarted, and load while one provider network
// fails. What they conclude is in `guarantees.mjs`; the phases only observe. They return rows through `run.rows` and throw
// when a guarantee is broken, so the phase is recorded as failed. Everything a phase reaches outside itself (the database,
// the simulators, Docker, the API, k6, the clock's waits) comes from the `world` the run built.
import {
  baselineRow,
  burstRows,
  calibrationHeld,
  commitsAfterRow,
  drainRow,
  dueOpen,
  faultLandedRow,
  faultRows,
  faultStep,
  neverResentRow,
  neverTwiceRow,
  oldestDue,
  recoveryRows,
  resentAfterPossible,
  returnAfter,
  windowsOf,
  workerBackAfter,
} from "./guarantees.mjs";
import { halvedRate, maxVusFor, mixedPlan, RATE_FLOOR } from "./k6.mjs";
import { failedRow } from "./phases.mjs";
import { brokenRows, machineSaid, slowRows } from "./summary.mjs";

const until = (world, at) => world.sleep(Math.max(0, at - Date.now()));
const FAULT_API_RATE = 10;
const DRAIN_POLL_MS = 5000;
const DRAIN_LIMIT_MS = 300_000;
const READ_TRIES = 5;
const READ_AGAIN_MS = 1000;
const OPEN_STATES = "('pending', 'claimed', 'processing', 'dispatching', 'retry_wait')";
const CONNECT_BUCKETS =
  "DELETE FROM app.rate_buckets WHERE scope IN ('tenant_create', 'connect_start', 'connect_callback')";
const UUID = /^[0-9a-f-]{36}$/;
// Marks one k6 run's post texts, so no two runs of the suite make the same text.
const runTag = () => crypto.randomUUID().slice(0, 8);

const missedSaid = (one) => `${one.name} ${one.value} (limit ${one.limit ?? "none"} ${one.unit ?? ""})`;
const slowSaid = (one) =>
  one.violations?.length ? `${one.name} [${one.violations.slice(0, 3).join(", ")}]` : missedSaid(one);

// The run log's one line per phase: its verdict and what missed; slow rows, findings and rows that were not run are
// named as such, so a held phase never hides a skipped one.
const verdictLine = (name, rows, planting) => {
  const broke = brokenRows(rows);
  const slow = slowRows(rows);
  const findings = rows.filter((one) => !one.notRun && !one.pass && one.finding);
  const notRun = rows.filter((one) => one.notRun).map((one) => `${one.name} (${one.notRun})`);
  const held = notRun.length > 0 ? "not judged" : `held (${rows.length} rows)`;
  const verdict =
    broke.length === 0
      ? `${name}: ${held}`
      : `${name}: broke ${broke.length} of ${rows.length} rows: ${broke.map(missedSaid).join("; ")}`;
  const slowText =
    slow.length === 0 ? "" : `; slow: ${slow.map(slowSaid).join("; ")}; machine: ${machineSaid(planting)}`;
  const findingsText = findings.length === 0 ? "" : `; findings: ${findings.map(missedSaid).join("; ")}`;
  return `${verdict}${slowText}${findingsText}${notRun.length === 0 ? "" : `; not run: ${notRun.join("; ")}`}\n`;
};

export function finish(run, name, rows, detail) {
  run.rows.push(...rows);
  run.write(`${name}.json`, { rows, ...detail });
  process.stderr.write(verdictLine(name, rows, run.planting));
  const failed = brokenRows(rows).map((one) => one.name);
  if (failed.length > 0) throw new Error(`${name} broke a guarantee: ${failed.join(", ")}`);
}

const commitAttempts = (world) =>
  world
    .rows(
      `SELECT operation_id, attempt_no, step, effect,
              (SELECT o.provider_id FROM app.operations o WHERE o.id = app.operation_attempts.operation_id)
         FROM app.operation_attempts WHERE step = 'commit'`,
    )
    .map(([operation, number, step, effect, network]) => ({
      operation,
      number: Number(number),
      step,
      effect,
      network,
    }));

// What each network saw against what the ledger holds for it, for the networks that have either.
function byNetwork(seen, taken) {
  const operations = Map.groupBy(taken.values(), ([first]) => first.network);
  return Object.entries(seen)
    .map(([network, { effects }]) => ({ network, effects, operations: operations.get(network)?.length ?? 0 }))
    .filter((one) => one.effects > 0 || one.operations > 0);
}

const mayHaveTaken = (attempts) =>
  Map.groupBy(
    attempts.filter((one) => one.effect !== "none"),
    (one) => one.operation,
  );

// The ledger is read on both sides of the simulators, so a commit that starts meanwhile cannot decide the verdict. More
// effects than the later read holds is a second send, no more than the earlier one holds is none, and anything between is
// read again. Commits that never stop starting are judged by the earlier read, which may accuse but never clears.
async function ledgerAndEffects(world) {
  for (let tries = 1; ; tries += 1) {
    const before = mayHaveTaken(commitAttempts(world));
    const seen = await world.seen();
    const attempts = commitAttempts(world);
    const after = mayHaveTaken(attempts);
    const effects = Object.values(seen).reduce((sum, one) => sum + one.effects, 0);
    const inDoubt = effects > before.size && effects <= after.size;
    const taken = inDoubt ? before : after;
    if (!inDoubt || tries === READ_TRIES)
      return { attempts, taken, effects, seen, networks: byNetwork(seen, taken) };
    await world.sleep(READ_AGAIN_MS);
  }
}

// Nothing twice and nothing resent, read from the ledger and the simulators after a phase. `exact` is for a phase with no
// disturbance, where the simulators' effects must be exactly the published variants. `since` (a time in ms) is when a
// disturbance ended: some commit must have been attempted after it, so a worker that publishes nothing cannot pass.
// `ownTexts` is for a run whose every post has a text of its own, so what the simulators stored can be checked by text.
export async function ledgerVerdicts(world, label, exact, { since = null, ownTexts = false } = {}) {
  const { attempts, taken, effects, seen, networks } = await ledgerAndEffects(world);
  const published = Number(world.rows("SELECT count(*) FROM app.operations WHERE state = 'published'")[0][0]);
  return [
    neverTwiceRow(label, {
      effects,
      effectOps: taken.size,
      published,
      doubleOps: [...taken].filter(([, list]) => list.length > 1).map(([operation]) => operation),
      exact,
      networks,
      seen,
      ownTexts,
    }),
    neverResentRow(resentAfterPossible(attempts)),
    ...(since === null
      ? []
      : [
          commitsAfterRow(
            label,
            Number(
              world.rows(
                `SELECT count(*) FROM app.operation_attempts WHERE step = 'commit' AND started_at > to_timestamp(${since / 1000})`,
              )[0][0],
            ),
          ),
        ]),
  ];
}

/** Thousands of posts all due in the same minute: how late each publish starts, and that none is missed, failed or sent twice. */
export async function burstPhase(run, world) {
  const count = run.scale.guarantees.burst;
  const cookies = (await world.people()).map((one) => one.cookie);
  const due = new Date(Math.ceil((Date.now() + 150_000 + count * 150) / 60_000) * 60_000);
  const prepared = await world.burst.prepare(
    { cookies, targets: world.targets },
    count,
    due.toISOString().slice(0, 16),
  );
  if (prepared.scheduled !== count)
    throw new Error(`${prepared.scheduled} of ${count} posts were scheduled: ${prepared.errors.join("; ")}`);
  await until(world, due.getTime() - 20_000);
  const work = await world.observed("burst", () => world.burst.work({ rows: world.rows }, due, prepared));
  const states = work.operationStates;
  finish(
    run,
    "burst",
    [
      ...burstRows({
        lateness: work.claimDelaySeconds,
        scheduled: count,
        published: states.published ?? 0,
        missed: states.missed ?? 0,
        failed: states.failed ?? 0,
      }),
      ...(await ledgerVerdicts(world, "burst", true, { ownTexts: true })),
    ],
    { work },
  );
}

// Seconds from `startedAt` to the first attempt after it; null when no attempt came.
const firstClaimSeconds = (world, startedAt) => {
  const at = startedAt / 1000;
  const [found] = world.rows(
    `SELECT round(extract(epoch FROM min(started_at) - to_timestamp(${at}))::numeric, 1) FROM app.operation_attempts WHERE started_at > to_timestamp(${at})`,
  );
  return found?.[0] ? Number(found[0]) : null;
};

const CALIBRATION_SECONDS = 30;
const fixedRate = (rate, seconds) =>
  Array.from({ length: seconds / 10 }, () => ({ duration: "10s", target: rate }));

// Holds each candidate rate for `seconds` (30 unless the caller needs a longer hold), starting at the run's rate and halving
// down to the floor, until the worst window is within 80 percent of the limit. The last candidate is the rate to use: the one that held,
// or the floor when none did.
export async function calibrate(world, seconds = CALIBRATION_SECONDS) {
  const tried = [];
  for (let rate = world.recoveryRate; ; rate = halvedRate(rate)) {
    const stages = fixedRate(rate, seconds);
    let result;
    try {
      const plan = mixedPlan({ stages });
      result = await world.k6Invoke({ scenario: "calibration", plan, abort: false, textTag: runTag() });
    } catch (error) {
      world.stopK6("calibration");
      throw error;
    }
    const windows = windowsOf(result);
    tried.push({ rate, held: calibrationHeld(windows), windows });
    if (tried.at(-1).held || rate === RATE_FLOOR) return tried;
  }
}

// The queue after a load that has just ended. A commit still on its way would be judged half done, and a queue that does not
// empty is a fault of its own.
async function drainedAfterLoad(world, label) {
  const samples = [];
  await sampleDrain(world, Date.now(), samples);
  const name = `${label} queue drained after the load`;
  return { samples, row: { ...drainRow({ samples }), name, finding: false } };
}

const notRunReason = (calibration, rate, seconds) =>
  calibration.at(-1).held
    ? `the windows before the kill were outside the limits at ${rate} a second`
    : `no rate down to ${RATE_FLOOR} a second held the limits for ${seconds} s`;

/**
 * Load at a fixed total rate while the worker is killed and, after it is back, the database is restarted. It records how long
 * the API took to be back after each, the time from the worker's start to its first claim, and that nothing went out twice.
 * The disturbances are placed on k6's own clock (its result carries the real start), because k6 starts some seconds after
 * the phase's start and its windows count from its own.
 */
export async function recoveryPhase(run, world) {
  const g = run.scale.guarantees;
  const holdSeconds = g.killAtMinute * 60;
  const calibration = await calibrate(world, holdSeconds);
  const rate = calibration.at(-1).rate;
  run.recoveryFound = { rate, tried: calibration.map(({ rate: tried, held }) => ({ rate: tried, held })) };
  const stages = fixedRate(rate, g.recoveryMinutes * 60);
  const began = Date.now();
  const events = {};
  const disturb = async () => {
    await until(world, began + g.killAtMinute * 60_000);
    events.killed = Date.now();
    world.docker("kill", world.worker);
    await world.sleep(g.workerDownSeconds * 1000);
    events.started = Date.now();
    world.docker("start", world.worker);
    await until(world, began + g.restartAtMinute * 60_000);
    events.restarted = Date.now();
    world.docker("restart", world.database);
    events.reconnectTries = await world.reconnect();
  };
  const [result] = await alongside(world, "recovery", [
    world.k6Invoke({ scenario: "recovery", plan: mixedPlan({ stages }), abort: false, textTag: runTag() }),
    disturb(),
  ]);
  if (!Number.isFinite(result.startedAt)) throw new Error("k6 start time missing from the recovery result");
  const windows = windowsOf(result);
  const at = (time) => (time - result.startedAt) / 1000;
  const baseline = baselineRow(result, holdSeconds);
  const notRun = baseline.pass ? null : notRunReason(calibration, rate, holdSeconds);
  const drained = await drainedAfterLoad(world, "recovery");
  const rows = [
    baseline,
    ...recoveryRows({
      notRun,
      workerBack: workerBackAfter(windows, at(events.killed), at(events.restarted)),
      firstClaimSeconds: firstClaimSeconds(world, events.started),
      databaseBack: returnAfter(windows, at(events.restarted)),
    }),
    drained.row,
    ...(await ledgerVerdicts(world, "recovery", false, { since: events.restarted, ownTexts: true })),
  ];
  const { reconnectTries, ...times } = events;
  const connections = { lost: world.lost, reconnectTries };
  const detail = { rate, calibration, events: times, windows, connections };
  finish(run, "recovery", rows, { ...detail, drainSamples: drained.samples });
}

// A k6 run beside the work of its phase. The k6 container is stopped as soon as one task fails, and after the run otherwise.
// Every task is still waited for, so a failed run never leaves the worker killed, the database restarting or a hold in
// place behind the phase. The first failure is the one thrown: the stopped k6 run fails after it.
export async function alongside(world, scenario, tasks) {
  let first = null;
  const done = await Promise.all(
    tasks.map((task) =>
      Promise.resolve(task).catch((error) => {
        if (first) return;
        first = { error };
        world.stopK6(scenario);
      }),
    ),
  );
  if (first) throw first.error;
  world.stopK6(scenario);
  return done;
}

const faultDetail = (rows) =>
  rows.map(([count, p95]) => ({ posts: Number(count), p95Seconds: Number(p95) }))[0] ?? null;

/** One call to the simulators' control listener; its answer is the JSON it sent. */
export async function control(facts, body) {
  const answer = await fetch(`http://127.0.0.1:${facts.controlPort}/control`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-control-token": facts.controlToken },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!answer.ok) throw new Error(`the simulators' control answered ${answer.status} to ${String(body.do)}`);
  return answer.json();
}

// Each second the step says what to arm, hold or release, from how many requests the faulted network has seen; the hold is
// always released, whatever happened.
async function runFaults(world, startedAt, plan) {
  let armedAtRequests = null;
  let arms = 0;
  try {
    for (let at = 0; at <= plan.seconds; at += 1) {
      await until(world, startedAt + at * 1000);
      const { discord } = await world.control({ do: "state" });
      const step = faultStep({ ...plan, at, requests: discord.requestsSeen, armedAtRequests, arms });
      for (const body of step.calls) await world.control(body);
      if (step.armed) {
        armedAtRequests = discord.requestsSeen;
        arms += 1;
      }
    }
  } finally {
    await world.control({ do: "hold", rule: null });
  }
}

const textPost = async (world, target, text) => {
  const base = `/api/v1/workspaces/${target.workspace}`;
  const draft = {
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
  };
  const post = (await world.call("POST", `${base}/posts`, draft, world.helper)).json.data;
  await world.call("POST", `${base}/posts/${post.id}/publish`, {}, world.helper, {
    "idempotency-key": crypto.randomUUID(),
    "if-match": `"${post.version_id}"`,
  });
};

// One post a second on each network until `stop`; a failed call is counted, not hidden.
async function publishLoop(world, stop) {
  const failed = [];
  for (let number = 0; Date.now() < stop; number += 1) {
    const tick = Date.now();
    await Promise.all(
      [
        ["discord", world.targets],
        ["telegram", world.otherTargets],
      ].map(([network, list]) =>
        textPost(world, list[number % list.length], `fault ${network} ${number}`).catch((error) =>
          failed.push(String(error.message).slice(0, 200)),
        ),
      ),
    );
    await world.sleep(Math.max(0, 1000 - (Date.now() - tick)));
  }
  return failed;
}

const SNAPSHOT_ROWS = 300;
const orNull = (text) => (text === "" || text === undefined ? null : text);

// The faulted network's open operations (their state, attempts, seconds to the next attempt and the last commit's status and
// error class) and the provider pauses still running, so the cause of a slow drain is read from the run. Ids, keys, texts
// and links are never selected, and the lists are bounded.
function operationSnapshot(world, seconds) {
  const ids = world.targets.map((one) => one.workspace).filter((id) => UUID.test(id));
  const operations =
    ids.length === 0
      ? []
      : world.rows(
          `SELECT o.state, o.attempt_count, round(extract(epoch FROM o.next_attempt_at - clock_timestamp())),
                  (SELECT concat_ws(' ', a.http_status, a.error_class) FROM app.operation_attempts a
                    WHERE a.operation_id = o.id AND a.step = 'commit' ORDER BY a.attempt_no DESC LIMIT 1)
             FROM app.operations o
            WHERE o.workspace_id IN (${ids.map((id) => `'${id}'`).join(", ")}) AND o.state IN ${OPEN_STATES}
            ORDER BY o.next_attempt_at NULLS FIRST LIMIT ${SNAPSHOT_ROWS}`,
        );
  const pauses = world.rows(
    `SELECT scope, round(extract(epoch FROM paused_until - clock_timestamp())), pause_reason
       FROM app.rate_buckets WHERE paused_until > clock_timestamp() ORDER BY paused_until DESC LIMIT ${SNAPSHOT_ROWS}`,
  );
  return {
    seconds,
    operations: operations.map(([state, attempts, nextIn, last]) => ({
      state,
      attempts: Number(attempts),
      nextAttemptInSeconds: orNull(nextIn) === null ? null : Number(nextIn),
      lastCommit: orNull(last),
    })),
    pauses: pauses.map(([scope, endsIn, reason]) => ({
      scope,
      endsInSeconds: Number(endsIn),
      reason: orNull(reason),
    })),
  };
}

// From the release, beside the load, every few seconds: the seconds since the release and the open operations by state,
// until none is open or five minutes have passed. The samples are the evidence the drain is judged from.
async function drainSamples(world, releasedAt, samples, snapshots) {
  await until(world, releasedAt);
  const snap = () => snapshots.push(operationSnapshot(world, Math.round((Date.now() - releasedAt) / 1000)));
  snap();
  try {
    await sampleDrain(world, releasedAt, samples);
  } finally {
    snap();
  }
}

/**
 * Each sample also counts the operations past their time that wait for a later try, which `open` leaves out in part; with
 * `untilNoneWaits` the sampling goes on until there is none of those either.
 */
export async function sampleDrain(world, releasedAt, samples, { untilNoneWaits = false } = {}) {
  while (Date.now() - releasedAt <= DRAIN_LIMIT_MS) {
    const states = world.rows(
      `SELECT state, count(*), count(*) FILTER (WHERE state = 'retry_wait' AND next_attempt_at > clock_timestamp()),
              count(*) FILTER (WHERE due_at <= clock_timestamp()
                AND (state = 'retry_wait' OR (state = 'pending' AND next_attempt_at > clock_timestamp()))),
              round(extract(epoch FROM clock_timestamp() - min(next_attempt_at)
                FILTER (WHERE state IN ('pending', 'retry_wait') AND next_attempt_at <= clock_timestamp())))
         FROM app.operations WHERE state IN ${OPEN_STATES} GROUP BY state`,
    );
    const open = dueOpen(states);
    const waiting = states.reduce((sum, [, , , later]) => sum + Number(later), 0);
    const seconds = Math.round((Date.now() - releasedAt) / 1000);
    samples.push({ seconds, open, waiting, oldestDueSeconds: oldestDue(states) });
    if (Object.keys(open).length === 0 && !(untilNoneWaits && waiting > 0)) break;
    await world.sleep(DRAIN_POLL_MS);
  }
}

// The 429 and 503 answers the faulted network's commits got since `since` (a time in ms), counted by status from the ledger,
// since the simulators report how many requests they saw and not what they answered.
const faultAnswers = (world, since) => {
  const ids = world.targets.map((one) => one.workspace).filter((id) => UUID.test(id));
  if (ids.length === 0) return {};
  return Object.fromEntries(
    world
      .rows(
        `SELECT a.http_status, count(*) FROM app.operation_attempts a
          WHERE a.step = 'commit' AND a.http_status IN (429, 503) AND a.started_at > to_timestamp(${since / 1000})
            AND a.workspace_id IN (${ids.map((id) => `'${id}'`).join(", ")}) GROUP BY a.http_status`,
      )
      .map(([status, count]) => [status, Number(count)]),
  );
};

// How late the commits of these workspaces ended for the operations due since `since` (a time in ms), so the posts of the
// phases before it do not count; null when there are no workspaces to ask about.
const latenessOf = (world, targets, since) => {
  const ids = targets.map((one) => one.workspace).filter((id) => UUID.test(id));
  if (ids.length === 0) return null;
  return faultDetail(
    world.rows(
      `SELECT count(*), round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM a.finished_at - o.due_at))::numeric, 1)
         FROM app.operations o JOIN app.operation_attempts a ON a.operation_id = o.id AND a.step = 'commit' AND a.finished_at IS NOT NULL
        WHERE o.workspace_id IN (${ids.map((id) => `'${id}'`).join(", ")}) AND o.due_at >= to_timestamp(${since / 1000})`,
    ),
  );
};

/**
 * One network fails (429 with a retry-after, 5xx, and a stretch where its posts are held) while posts go to it and to a second
 * network and the API's reads run at a steady rate. It records the second network's publish p95 and the API's p95 and errors
 * during the fault, and that the queue drained within five minutes after the release.
 */
export async function faultPhase(run, world) {
  const g = run.scale.guarantees;
  const stages = Array.from({ length: (g.leadSeconds + g.faultSeconds + g.tailSeconds) / 10 }, () => ({
    duration: "10s",
    target: FAULT_API_RATE,
  }));
  const began = Date.now();
  const startedAt = began + g.leadSeconds * 1000;
  const releasedAt = startedAt + g.faultSeconds * 1000;
  const plan = { seconds: g.faultSeconds, holdAt: Math.round(g.faultSeconds / 3), holdSeconds: 15 };
  const k6 = world.k6Invoke({
    scenario: "fault",
    plan: { browsing: { stages, maxVus: maxVusFor("browsing", FAULT_API_RATE) } },
    abort: false,
  });
  const samples = [];
  const snapshots = [];
  let outcome;
  try {
    outcome = await alongside(world, "fault", [
      k6,
      publishLoop(world, releasedAt),
      runFaults(world, startedAt, plan),
      drainSamples(world, releasedAt, samples, snapshots),
    ]);
  } catch (error) {
    // The samples taken beside a run that failed are kept, and the drain is judged on them.
    run.write("fault.json", { failed: error.message, drainSamples: samples, openOperations: snapshots });
    run.rows.push(drainRow({ samples }), failedRow("fault", error.message));
    throw error;
  }
  const [result, failedPosts] = outcome;
  const drain = drainRow({ samples });
  const inFault = windowsOf({ scenarios: { browsing: result } }).filter(
    (one) => one.start >= g.leadSeconds && one.start < g.leadSeconds + g.faultSeconds,
  );
  const other = latenessOf(world, world.otherTargets, began);
  const faultsLanded = faultAnswers(world, startedAt);
  const rows = [
    ...faultRows({ other, windows: inFault }),
    faultLandedRow(faultsLanded),
    drain,
    ...(await ledgerVerdicts(world, "fault", false, { since: releasedAt, ownTexts: true })),
  ];
  finish(run, "fault", rows, {
    faultsLanded,
    failedPosts: failedPosts.length,
    faulted: latenessOf(world, world.targets, began),
    other,
    drain,
    drainSamples: samples,
    openOperations: snapshots,
  });
}

/**
 * `count` channels of a second network, so a fault on the first network can be told from the rest. They are all in one
 * workspace: the product lets only one workspace hold a bot, and they all use one bot token, so a second workspace would
 * be refused with a conflict.
 */
export async function secondNetwork(world, count, as = world.helper) {
  const telegramToken = world.simulatorModule.simulators().telegramTokens.journey;
  const org = (await world.call("POST", "/api/v1/organizations", { name: "perf fault", type: "agency" }, as))
    .json.data;
  const made = { organization_id: org.id, name: "fault network", default_tz: "UTC" };
  const workspace = (await world.call("POST", "/api/v1/workspaces", made, as)).json.data.id;
  const base = `/api/v1/workspaces/${workspace}/connect/telegram`;
  const targets = [];
  for (let number = 0; number < count; number += 1) {
    world.refill();
    await world.client.query(CONNECT_BUCKETS);
    const started = (await world.call("POST", `${base}/secret`, { secret: telegramToken }, as)).json.data;
    await world.say(
      { id: -1_001_234_000 - number, type: "channel", title: `Fault channel ${number}` },
      `/connect ${started.word}`,
    );
    await matched(world, `${base}/challenge/${started.challenge_id}`, as);
    const done = await world.call(
      "POST",
      `${base}/challenge/${started.challenge_id}/complete`,
      { word: started.word },
      as,
    );
    targets.push({ workspace, channel: done.json.data.channel_id, chat: String(-1_001_234_000 - number) });
  }
  return targets;
}

// The word is read by a job queued each minute, and one cut by the setup's own database restart is followed by the
// next only after up to about 90 s.
async function matched(world, path, as) {
  for (let tries = 0; tries < 120; tries += 1) {
    if ((await world.call("GET", path, undefined, as)).json.data.state === "matched") return;
    await world.sleep(1000);
  }
  throw new Error("the chat did not answer the connect word in 120 s");
}
