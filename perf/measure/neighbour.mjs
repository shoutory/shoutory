// The noisy neighbour: one workspace under the soak's load of reading and publishing, and the small workspaces that share the
// instance reading beside it. What the small workspaces see is judged; the large workspace's own windows are reported.
import { row, windowsOf, worstOf } from "./guarantees.mjs";
import { maxVusFor, mixedPlan } from "./k6.mjs";
import { failedRow } from "./phases.mjs";
import { LIMITS } from "./summary.mjs";

// The small workspaces' reads are a fifth of the rate the large workspace is given, at least one a second.
const NEIGHBOUR_SHARE = 0.2;

/**
 * The rows of the neighbour phase from the small workspaces' windows of {start, p95, errorRate}: their p95 alone, and their
 * p95 and error rate beside the large workspace. A window that answered nothing is a miss.
 */
export function neighbourRows({ alone, beside, windowSeconds }) {
  const label = `(${windowSeconds} s windows)`;
  const speed = (name, value) => ({ ...row(name, value, LIMITS.p95Ms, "ms"), kind: "speed" });
  return [
    speed(`neighbour small workspaces p95 alone ${label}`, worstOf(alone, "p95")),
    speed(`neighbour small workspaces p95 beside the large one ${label}`, worstOf(beside, "p95")),
    row(
      `neighbour small workspaces errors beside the large one ${label}`,
      worstOf(beside, "errorRate"),
      LIMITS.errorRate,
      "ratio",
    ),
  ];
}

const stagesOf = ({ stageSeconds }, count, rate) =>
  Array.from({ length: count }, () => ({ duration: `${stageSeconds}s`, target: rate }));

const smallReads = (reads, count, config) => ({
  stages: stagesOf(config, count, reads),
  maxVus: maxVusFor("browsing", reads),
});

const onlyScenarios = (result, names) => ({
  scenarios: Object.fromEntries(names.map((name) => [name, result.scenarios[name]])),
});

/**
 * The small workspaces read alone first, then again while the large workspace takes browsing and publishing at the soak
 * rate. Both are runs at a fixed rate with no abort rules, and k6 stops whatever happens. The first stage of each run ramps
 * up from one a second, so its window carries a lighter load.
 */
export async function neighbourPhase(run, world) {
  const config = run.scale.neighbour;
  const { rate, source } = world.soak ?? {};
  if (!rate) throw new Error("there is no soak rate: the rate phase did not complete");
  const reads = Math.max(1, Math.round(rate * NEIGHBOUR_SHARE));
  const windows = { alone: [], beside: [], large: [] };
  let failure = null;
  try {
    const alone = await runOf(world, "neighbour-alone", {
      neighbour: smallReads(reads, config.aloneStages, config),
    });
    // k6 writes a run of one scenario with its stages flat, not under `scenarios`.
    windows.alone = windowsOf({ scenarios: { neighbour: alone } }, config.stageSeconds);
    const mix = mixedPlan({ stages: stagesOf(config, config.stages, rate) });
    const beside = await runOf(world, "neighbour", {
      browsing: mix.browsing,
      publishing: mix.publishing,
      neighbour: smallReads(reads, config.stages, config),
    });
    windows.beside = windowsOf(onlyScenarios(beside, ["neighbour"]), config.stageSeconds);
    windows.large = windowsOf(onlyScenarios(beside, ["browsing", "publishing"]), config.stageSeconds);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // What the first run measured is kept when the second throws, with a failed row for the rest.
    run.write("neighbour.json", {
      rate,
      source,
      smallReadsPerSecond: reads,
      stageSeconds: config.stageSeconds,
      windows,
      ...(failure ? { failed: failure.message } : {}),
    });
    run.rows.push(
      ...neighbourRows({ alone: windows.alone, beside: windows.beside, windowSeconds: config.stageSeconds }),
    );
    if (failure) run.rows.push(failedRow("neighbour", failure.message));
  }
}

async function runOf(world, scenario, plan) {
  try {
    return await world.k6Invoke({ scenario, plan, abort: false });
  } finally {
    world.stopK6(scenario);
  }
}
