// Runs the k6 breakpoint scenarios of `perf/measure/k6/load.js` in the `grafana/k6` container (AGPL-3.0: used only as an
// image in CI, never installed, bundled or shipped). The script writes one file per scenario with each stage's p95,
// failure rate and request count; the breakpoint is read from those.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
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
  { name: "sync", about: "channel sync", reason: "no channel-sync job or route exists yet to drive" },
];

// The generator CPU above which a run is invalid: the load generator itself is then the limit.
export const GENERATOR_CPU_LIMIT = 80;
const THRESHOLDS_CROSSED = 99;
const POLL_MS = 5000;

/** The `docker run` arguments of one scenario; the work folder is read-only and the output folder is the only one written. */
export function k6Args({ image, scenario, stages, baseUrl, origin, workDir, outDir, scriptDir, name, user }) {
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
    `STAGES=${JSON.stringify(stages)}`,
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

/**
 * The last stage that held (p95 and failure rate under the limits) and the first that did not. When every stage held there
 * is no breakpoint inside the ramp, and the answer says so instead of naming the top of the ramp as a limit.
 */
export function breakpointOf(result) {
  const held = (stage) =>
    stage.requests > 0 && stage.p95 < LIMITS.p95Ms && stage.failureRate < LIMITS.errorRate;
  const first = result.stages.findIndex((stage) => stage.requests > 0 && !held(stage));
  const lastHeld = result.stages.reduce(
    (at, stage, index) => (held(stage) && (first === -1 || index < first) ? index : at),
    -1,
  );
  return {
    heldRate: lastHeld === -1 ? null : result.stages[lastHeld].target,
    failedRate: first === -1 ? null : result.stages[first].target,
    reachedBreakpoint: first !== -1,
    dropped: result.dropped,
  };
}

/**
 * The summary row of one scenario: the highest rate that held. It is a pass when some stage held and the load generator
 * was not the limit, and it says whether the ramp reached a breakpoint or held to its top.
 */
export function breakpointRow(scenario, { heldRate, failedRate, reachedBreakpoint, invalid }) {
  return {
    name: `k6 ${scenario} breakpoint`,
    value: heldRate,
    unit: "sessions per second",
    pass: heldRate !== null && !invalid,
    reachedBreakpoint,
    failedRate,
  };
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
export async function runScenario({
  args,
  name,
  read,
  shouldStop = async () => false,
  log = () => undefined,
  outputFile,
}) {
  const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
  let errors = "";
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (piece) => {
      output = (output + piece).slice(-OUTPUT_BYTES);
    });
  child.stderr.on("data", (piece) => {
    errors = (errors + piece).slice(-2000);
  });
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
  if (outputFile) writeFileSync(outputFile, `exit ${code}\n${output}`);
  if (code !== 0 && code !== THRESHOLDS_CROSSED && !stoppedBySampler)
    throw new Error(`k6 ended with ${code}: ${errors.trim().slice(-400)}`);
  const result = read();
  log(`${result.scenario}: ${JSON.stringify(breakpointOf(result))}`);
  return {
    ...result,
    breakpoint: breakpointOf(result),
    generatorCpuMax: cpuMax,
    invalid: cpuMax > GENERATOR_CPU_LIMIT,
    stoppedBySampler,
  };
}
