// Runs the k6 breakpoint scenarios of `perf/measure/k6/load.js` in the `grafana/k6` container (AGPL-3.0: used only as an
// image in CI, never installed, bundled or shipped). The script writes one file per scenario with each stage's p95,
// failure rate and request count; the breakpoint is read from those.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { FAILED_LINES, FAILED_MARK } from "./k6/answer.js";
import { DEFAULT_SESSION_SECONDS, endsOf, figureOf, SESSION_SECONDS, stageAt } from "./k6/stages.js";
import { LIMITS } from "./summary.mjs";

const OUTPUT_BYTES = 64 * 1024;

/** The scenarios, in the order they run. A scenario with no `reason` is run; one with a reason says why it is not. */
export const SCENARIOS = [
  { name: "browsing", about: "sessions that open the lists and the calendar with think time" },
  { name: "scheduling", about: "posts scheduled a month ahead, the stock of held posts" },
  {
    name: "publishing",
    about: "posts published at once through the ledger, the queue and the provider simulators",
  },
  { name: "uploads", about: "images registered, put and completed" },
  { name: "signingIn", about: "password sign-ins, one seeded user each from its own address" },
  { name: "sync", about: "channel sync", reason: "no channel-sync job or route exists yet to drive" },
];
export const RUNNABLE = SCENARIOS.filter((one) => !one.reason);

/**
 * The share of the sessions of a mixed run each scenario gets, in percent. About 76 percent of the requests are reads, in
 * the 70/30 to 90/10 range public sources give for web applications. It is an assumption until real traffic is measured.
 */
const MIX = { browsing: 68, scheduling: 8, publishing: 8, uploads: 8, signingIn: 8 };

/** The lowest total rate a search for a holding rate tries, in new sessions a second. */
export const RATE_FLOOR = 0.5;

/** The next rate down: half, in whole hundredths, since k6 is told a rate per 100 s, and no lower than the floor. */
export const halvedRate = (rate) => Math.max(RATE_FLOOR, Math.floor(rate * 50) / 100);

// A total in hundredths of a session a second, split by share so that the parts add up to it: what the whole parts leave
// over goes to the largest remainders.
function sharesOf(total) {
  const units = Math.round(total * 100);
  const parts = Object.values(MIX).map((share) => (units * share) / 100);
  const whole = parts.map(Math.floor);
  const left = units - whole.reduce((sum, one) => sum + one, 0);
  const largest = parts.map((part, at) => ({ at, rest: part - whole[at] })).sort((a, b) => b.rest - a.rest);
  for (const { at } of largest.slice(0, left)) whole[at] += 1;
  return whole.map((one) => one / 100);
}

/**
 * The plan of a mixed run from the stages of the total rate: each scenario gets its share in sessions a second, and the VU
 * cap of its own top rate.
 */
export function mixedPlan({ stages }) {
  const split = stages.map((stage) => sharesOf(stage.target));
  return Object.fromEntries(
    Object.keys(MIX).map((name, at) => {
      const own = stages.map(({ duration }, stage) => ({ duration, target: split[stage][at] }));
      return [
        name,
        { stages: own, totals: stages.map((one) => one.target), maxVus: maxVusFor(name, own.at(-1).target) },
      ];
    }),
  );
}

/** The VUs a scenario needs at `rate` new sessions a second: the rate times the longest session, plus half. */
export const maxVusFor = (scenario, rate) =>
  Math.max(1, Math.ceil(rate * (SESSION_SECONDS[scenario] ?? DEFAULT_SESSION_SECONDS) * 1.5));

/** The VUs all scenarios of a mixed run need at a total `rate`. */
export const mixedUsers = (rate) =>
  Object.values(mixedPlan({ stages: [{ duration: "1s", target: rate }] })).reduce(
    (sum, one) => sum + one.maxVus,
    0,
  );

// k6's guide to large tests gives 1 to 5 MB a VU for a simple script (read 2026-12-26). The runner has 16 GB, which the
// database and the app share with the generator.
const USER_MIB = 5;
const GENERATOR_MIB = 4096;
const MAX_USERS = Math.floor(GENERATOR_MIB / USER_MIB);

/**
 * The stages of one ramp: the rate starts at `start` and doubles each stage up to `ceiling`. A stage is cut when the runner
 * cannot hold the VUs `usersAt` its rate, or when it does not fit the `minutes` of the phase, and then that, not the
 * ceiling, is what a run that holds to its end was limited by.
 */
export function stagesFor({ start, ceiling, seconds, minutes, usersAt = () => 0 }) {
  const rates = [];
  for (let rate = start; rate <= ceiling; rate *= 2) rates.push(rate);
  const fitting = rates.filter((rate) => usersAt(rate) <= MAX_USERS);
  const room = Math.floor((minutes * 60) / seconds);
  const whole = fitting.length < rates.length ? "memory" : "ceiling";
  return {
    stages: fitting.slice(0, room).map((target) => ({ duration: `${seconds}s`, target })),
    limitedBy: fitting.length > room ? "deadline" : whole,
  };
}

// The generator CPU above which a run is invalid: the load generator itself is then the limit.
export const GENERATOR_CPU_LIMIT = 80;
const THRESHOLDS_CROSSED = 99;
const POLL_MS = 5000;

/** The `docker run` arguments of one scenario; the work folder is read-only and the output folder is the only one written. */
export function k6Args({
  image,
  scenario,
  plan,
  baseUrl,
  origin,
  workDir,
  outDir,
  scriptDir,
  name,
  user,
  abort = true,
  logFailed = false,
  textTag,
}) {
  return [
    "run",
    "--rm",
    "--name",
    name,
    // The image's own user cannot write into a folder the caller made; a summary it cannot write is only logged.
    ...(user ? ["--user", user] : []),
    "--network",
    "host",
    "-e",
    `SCENARIO=${scenario}`,
    "-e",
    `BASE_URL=${baseUrl}`,
    "-e",
    `ORIGIN=${origin}`,
    "-e",
    `PLAN=${JSON.stringify(plan)}`,
    ...(abort ? [] : ["-e", "ABORT=false"]),
    ...(logFailed ? ["-e", "LOG_FAILED=true"] : []),
    ...(textTag ? ["-e", `TEXT_TAG=${textTag}`] : []),
    "-e",
    `P95_MS=${LIMITS.p95Ms}`,
    "-e",
    `ERROR_RATE=${LIMITS.errorRate}`,
    "-e",
    "K6_NO_USAGE_REPORT=true",
    "-v",
    `${workDir}:/work:ro`,
    "-v",
    `${scriptDir}:/scripts:ro`,
    "-v",
    `${outDir}:/out`,
    image,
    "run",
    "--quiet",
    "/scripts/load.js",
  ];
}

const held = (stage) =>
  stage.requests > 0 && stage.p95 < LIMITS.p95Ms && stage.failureRate < LIMITS.errorRate;
const answeredBadly = (stage) => stage.requests > 0 && !held(stage);
const hadDrops = (stage) => (stage.dropped ?? 0) > 0;
// Every failure of the stage was the per-address limiter answering 429.
const limiterCaused = (stage) =>
  (stage.limited ?? 0) > 0 && stage.limited >= Math.round(stage.failureRate * stage.requests);

// The figure each stage is judged by stands in `p95`.
const judged = (stage) => ({ ...stage, p95: stage[figureOf(stage)] });

// The stage k6 stopped the run in: a threshold was crossed and the run ended short of its plan. The last figures of such a
// stage can pass, so they do not clear it.
function stoppedAt({ crossed, raw, stages }) {
  if (!crossed) return -1;
  const ran = raw.state.testRunDurationMs / 1000;
  const ends = endsOf(stages);
  if (ran >= ends.at(-1)) return -1;
  return Math.min(
    stageAt(ends, ran),
    stages.findLastIndex((stage) => stage.requests > 0),
  );
}

// The first stage that did not hold by its figures or its drops, or was stopped.
function firstFailed(result) {
  const bad = result.stages.findIndex((stage) => answeredBadly(stage) || hadDrops(stage));
  const stopped = stoppedAt(result);
  if (bad === -1 || (stopped !== -1 && stopped < bad)) return { first: stopped, byStop: stopped !== -1 };
  return { first: bad, byStop: bad === stopped };
}

/**
 * The last stage that held (its figure and failure rate under the limits, its planned iterations made) and the first that
 * did not; a stage k6 stopped the run in did not. A stage that answered under the limits and only fell short of its plan is
 * the load generator's limit, not the app's, so it is no breakpoint. When every stage held there is no breakpoint inside the
 * ramp, and the answer names why the ramp stopped (`limitedBy`: the ceiling or the deadline) instead of naming the top of
 * the ramp as a limit.
 */
export function breakpointOf(result, limitedBy = "ceiling") {
  if (!result.stages.some((stage) => stage.requests > 0))
    throw new Error("the run recorded no request in any stage, so there is nothing to judge");
  const stages = result.stages.map(judged);
  const { first, byStop } = firstFailed({ ...result, stages });
  const lastHeld = stages.reduce(
    (at, stage, index) => (held(stage) && (first === -1 || index < first) ? index : at),
    -1,
  );
  const failing = stages[first];
  const limiter = first !== -1 && answeredBadly(failing) && (failing.limiterOnly ?? limiterCaused(failing));
  const generatorLimited = first !== -1 && !limiter && !byStop && !answeredBadly(failing);
  const stopped =
    first === -1 ? limitedBy : limiter ? "limiter" : generatorLimited ? "generator" : "breakpoint";
  return {
    heldRate: lastHeld === -1 ? null : stages[lastHeld].target,
    failedRate: stopped === "breakpoint" ? failing.target : null,
    reachedBreakpoint: stopped === "breakpoint",
    generatorLimited,
    stopped,
    dropped: result.dropped,
  };
}

const maximum = (list) => (list.length === 0 ? null : Math.max(...list));

/**
 * The breakpoint of a mixed run, read stage by stage over every scenario: a stage held when all of its scenarios held, and
 * the first stage where any failed (or dropped) is the breakpoint, with the scenarios that failed named. `perScenario` is
 * each scenario's p95, failure rate and requests at the last stage that held, or at the stage that broke when none held.
 */
export function mixedBreakpointOf(result, limitedBy) {
  const names = Object.keys(result.scenarios);
  // Each scenario is judged by its own figure before the stage takes the worst of them.
  const each = (at) => names.map((name) => ({ name, ...judged(result.scenarios[name].stages[at]) }));
  const broke = (one) => answeredBadly(one) || hadDrops(one);
  const stages = result.scenarios[names[0]].stages.map((first, at) => {
    const now = each(at);
    const ran = now.filter((one) => one.requests > 0);
    const bad = now.filter(broke);
    const worst = maximum(ran.map((one) => one.p95));
    return {
      target: first.total,
      duration: first.duration,
      requests: ran.reduce((sum, one) => sum + one.requests, 0),
      p95: worst,
      median: worst,
      failureRate: maximum(ran.map((one) => one.failureRate)),
      dropped: now.reduce((sum, one) => sum + (one.dropped ?? 0), 0),
      limiterOnly: bad.length > 0 && bad.every(limiterCaused),
    };
  });
  const found = breakpointOf({ ...result, stages }, limitedBy);
  const failedAt = firstFailed({ ...result, stages }).first;
  const heldAt = stages.findIndex((one) => one.target === found.heldRate);
  return {
    ...found,
    failedScenarios:
      failedAt === -1
        ? []
        : each(failedAt)
            .filter(broke)
            .map((one) => one.name),
    perScenario: names.map((name) => {
      const shown = heldAt === -1 ? failedAt : heldAt;
      const at = shown === -1 ? undefined : each(shown).find((one) => one.name === name);
      return {
        name,
        p95: at?.p95 ?? null,
        failureRate: at?.failureRate ?? null,
        requests: at?.requests ?? null,
        stage: heldAt === -1 ? "broke" : "held",
      };
    }),
  };
}

export const uploadSizesRow = ({ made, stored }) => ({
  name: "k6 uploads: files not stored at their registered size",
  value: made - stored,
  limit: 0,
  unit: "files",
  pass: made > 0 && stored === made,
  note: `${made} registered`,
});

/** The summary rows of a mixed run: its breakpoint, and for each scenario its p95 at the last stage that held. */
export function mixedRows(found) {
  return [
    {
      ...breakpointRow("mixed", found),
      failedScenarios: found.failedScenarios,
      floorIfConstrained: true,
    },
    ...found.perScenario.map((one) => ({
      name: `k6 mixed ${one.name} p95`,
      kind: "speed",
      value: one.p95,
      limit: LIMITS.p95Ms,
      unit: "ms",
      pass: typeof one.p95 === "number" && one.p95 < LIMITS.p95Ms,
      failureRate: one.failureRate,
      requests: one.requests,
      ...(one.stage === "broke"
        ? { note: "no stage held: these are the numbers of the stage that broke" }
        : {}),
    })),
  ];
}

const WARM_UP_SECONDS = 10;

/** One scenario at one rate: a warm-up stage, then the stage that is measured, both at the same rate. */
export const writeBurstPlan = ({ rate, seconds }) => ({
  writeBurst: {
    stages: [
      { duration: `${WARM_UP_SECONDS}s`, target: rate },
      { duration: `${seconds}s`, target: rate },
    ],
    maxVus: maxVusFor("writeBurst", rate),
  },
});

const WITHOUT_NOTIFY =
  "not run: it needs the two statement triggers that call pg_notify (outbox_notify_trigger on app.outbox and notifications_notify_trigger on app.notifications) taken off the measure database, which this run does not do";

const NOT_MEASURED = "k6 wrote no measured stage for the write burst";
const measuredRow = (name, unit, value, reason) =>
  value === null || value === undefined
    ? { name, value: null, unit, info: true, notRun: reason }
    : { name, value, unit, info: true };

/**
 * The rows of the write burst: the latency of the requests of the measured stage (each one ends in a commit that sends a
 * NOTIFY), the lock waits on the NOTIFY lock and the queue's fill the database sampler saw, as figures, not judged.
 */
export function writeBurstRows({ result, sampled, seconds }) {
  const held = result?.stages?.[1];
  const values = result?.raw?.metrics?.writeBurst_latency_stage_1?.values;
  const fromStage = (value) => (held && held.requests > 0 ? value : null);
  const lockWaits = sampled
    ? Object.entries(sampled.waits)
        .filter(([key]) => key.endsWith("|Lock|object"))
        .reduce((sum, [, count]) => sum + count, 0)
    : null;
  const sampling = "the database sampler gave no answer for the burst";
  return [
    measuredRow("write burst request p50", "ms", fromStage(values?.med), NOT_MEASURED),
    measuredRow("write burst request p95", "ms", fromStage(held?.p95), NOT_MEASURED),
    measuredRow("write burst request max", "ms", fromStage(values?.max), NOT_MEASURED),
    measuredRow("write burst failure rate", "ratio", fromStage(held?.failureRate), NOT_MEASURED),
    measuredRow(
      "write burst requests per second",
      "requests per second",
      fromStage(held ? held.requests / seconds : null),
      NOT_MEASURED,
    ),
    measuredRow("write burst NOTIFY lock samples", "samples", lockWaits, sampling),
    measuredRow("write burst notification queue peak", "ratio", sampled?.notificationQueuePeak, sampling),
    { name: "write burst without NOTIFY", value: null, info: true, notRun: WITHOUT_NOTIFY },
  ];
}

const NOTES = {
  ceiling: (rate) => `no breakpoint up to ${rate}/s (stopped at the ceiling)`,
  deadline: (rate) => `no breakpoint up to ${rate}/s (stopped at the deadline)`,
  "queue lag": (rate) => `no breakpoint up to ${rate}/s (stopped on queue lag)`,
  memory: (rate) => `no breakpoint up to ${rate}/s (stopped where the runner's memory holds no more users)`,
  generator: (rate) =>
    `generator-limited after ${rate}/s: the load generator started fewer sessions than planned, not a breakpoint`,
  limiter: () => "limited by the per-address limiter, not by the app",
};

/**
 * The summary row of one scenario: the highest rate that held. It is a pass when some stage held and the load generator
 * was not the limit, and it says whether the ramp reached a breakpoint or held to its top and why it stopped.
 */
export function breakpointRow(
  scenario,
  { heldRate, failedRate, reachedBreakpoint, invalid, stopped, stoppedOn, dropped },
) {
  if (stopped === "limiter")
    return { name: `k6 ${scenario} breakpoint`, value: null, notRun: NOTES.limiter() };
  return {
    name: `k6 ${scenario} breakpoint`,
    value: heldRate,
    unit: "sessions per second",
    pass: heldRate !== null && !invalid,
    reachedBreakpoint,
    failedRate,
    stopped,
    dropped,
    ...(NOTES[stopped] ? { note: NOTES[stopped](heldRate) } : {}),
    ...(stoppedOn && stopped === "breakpoint" ? { note: `k6 stopped it on ${stoppedOn}` } : {}),
  };
}

/** The rows of one scenario's run; a run that throws is that scenario's failed row, so the scenarios after it still run. */
export async function scenarioRows(name, work) {
  try {
    return await work();
  } catch (error) {
    return [
      { name: `k6 ${name} breakpoint`, value: null, pass: false, note: String(error.message).slice(0, 300) },
    ];
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// docker stats prints "12.34%": the share of one core, so it can pass 100 on a container with several.
function generatorCpu(name) {
  const ran = spawnSync("docker", ["stats", "--no-stream", "--format", "{{.CPUPerc}}", name], {
    encoding: "utf8",
  });
  return ran.status === 0 ? Number.parseFloat(ran.stdout) : null;
}

/**
 * Runs one scenario to its end, to its own abort, or until `shouldStop()` (the side sampler's verdict on claim lag and
 * errors) answers true. Exit 99 is k6 saying a threshold was crossed, which is how a breakpoint ends a run; any other
 * failure stops the measurement. `read` answers the scenario's output file.
 */
// The first failed requests' lines, kept apart: the output's tail would lose them.
function firstFailures(stream) {
  const lines = [];
  let rest = "";
  stream.on("data", (piece) => {
    const whole = (rest + piece).split("\n");
    rest = whole.pop().slice(-OUTPUT_BYTES);
    for (const line of whole) if (lines.length < FAILED_LINES && line.includes(FAILED_MARK)) lines.push(line);
  });
  return lines;
}

const withFailures = (failed, output) =>
  [...failed, ...output.split("\n").filter((line) => !line.includes(FAILED_MARK))].join("\n");

/** Adds to the verdict of a run k6 stopped the metrics its log names. */
function nameStop(breakpoint, output) {
  const named = /thresholds on metrics '([^']+)' were crossed/.exec(output)?.[1];
  if (!breakpoint || !named) return;
  breakpoint.stoppedOn = named;
  // A mix whose end figures all pass would otherwise name no scenario: the metrics k6 named begin with theirs.
  if (breakpoint.failedScenarios?.length === 0)
    breakpoint.failedScenarios = [...new Set(named.split(", ").map((metric) => metric.split("_")[0]))];
}

export async function runScenario({
  args,
  name,
  read,
  shouldStop = async () => false,
  log = () => undefined,
  outputFile,
  limitedBy,
  judge = breakpointOf,
  command = "docker",
  abort = true,
}) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let errors = "";
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (piece) => {
      output = (output + piece).slice(-OUTPUT_BYTES);
    });
  child.stderr.on("data", (piece) => {
    errors = (errors + piece).slice(-2000);
  });
  const failed = firstFailures(child.stderr);
  const exited = new Promise((done) => child.on("close", done));
  let cpuMax = 0;
  let stoppedBySampler = false;
  for (let running = true; running; ) {
    const outcome = await Promise.race([exited.then(() => "exit"), sleep(POLL_MS).then(() => "tick")]);
    if (outcome === "exit") break;
    cpuMax = Math.max(cpuMax, generatorCpu(name) ?? 0);
    if (await shouldStop()) {
      stoppedBySampler = true;
      spawnSync("docker", ["stop", "--time", "30", name]);
      running = false;
    }
  }
  const code = await exited;
  // k6 only logs a summary it could not write, so what it said is kept for the one reading a missing file.
  if (outputFile) writeFileSync(outputFile, `exit ${code}\n${withFailures(failed, output)}`);
  if (code !== 0 && code !== THRESHOLDS_CROSSED && !stoppedBySampler)
    throw new Error(`k6 ended with ${code}: ${errors.trim().slice(-400)}`);
  const result = read();
  // A run the side sampler stopped did not reach its ceiling, so the ceiling is not the reason it stopped.
  // A run with no abort rules measures what happens at a fixed rate and has no breakpoint to judge.
  const crossed = code === THRESHOLDS_CROSSED;
  const breakpoint = abort ? judge({ ...result, crossed }, stoppedBySampler ? "queue lag" : limitedBy) : null;
  if (crossed) nameStop(breakpoint, output);
  if (breakpoint) log(`${result.scenario}: ${JSON.stringify(breakpoint)}`);
  return {
    ...result,
    breakpoint,
    generatorCpuMax: cpuMax,
    invalid: cpuMax > GENERATOR_CPU_LIMIT,
    stoppedBySampler,
  };
}
