// The one summary.json of a measurement run: a verdict for each row against its threshold (a pass, a miss, or `slow` for
// a time bound), the breakpoints, the first shared bottleneck, the heaviest statements and the change against the previous
// summary. A value a run did not observe is written as null and is a miss, never a pass.
import { readFileSync } from "node:fs";

/** The k6 abort rule: p95 under 300 ms and fewer than 1 percent of requests failing (both strict). */
export const LIMITS = { p95Ms: 300, errorRate: 0.01 };

const row = (name, value, limit, unit) => ({
  name,
  value,
  limit,
  unit,
  pass: typeof value === "number" && value < limit,
});

/** The rows of one k6 summary (the `data` of handleSummary) against the limits. */
export function judgeK6(data, limits = LIMITS) {
  const duration = data.metrics?.http_req_duration?.values?.["p(95)"];
  const failed = data.metrics?.http_req_failed?.values?.rate;
  return [
    { ...row("http_req_duration p95", duration ?? null, limits.p95Ms, "ms"), kind: "speed" },
    row("http_req_failed rate", failed ?? null, limits.errorRate, "ratio"),
  ];
}

// A container is saturated at this share of the CPU it is pinned to.
const SATURATED = 0.9;

/**
 * The first container to reach 90 percent of its CPU share, from samples of {second, name, cpuPercent} in time order and
 * each container's share in percent (200 for two cores); null when none did, so the report never names a bottleneck it
 * did not see.
 */
export function firstSaturated(samples, shares) {
  const hit = samples.find((one) => one.cpuPercent >= shares[one.name] * SATURATED);
  return hit ? { name: hit.name, second: hit.second } : null;
}

/** Current minus previous for each row, so a faster run is negative; no previous summary is a first run. */
export function compare(current, previous) {
  if (previous === null || previous === undefined) return { firstRun: true, deltas: [] };
  const before = new Map(previous.rows.map((one) => [one.name, one.value]));
  const deltas = current.rows.map((one) => {
    const was = before.get(one.name);
    const known = typeof one.value === "number" && typeof was === "number";
    return { name: one.name, delta: known ? one.value - was : null };
  });
  return { firstRun: false, deltas };
}

/** The previous summary committed in the repository, or null when there is none yet. */
export function readPrevious(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

const missedRows = (rows) => rows.filter((one) => !one.notRun && !one.info && !one.pass && !one.finding);

// A time bound that was measured and not met. One that was never measured is not slow: it is broken.
const isSlow = (one) => one.kind === "speed" && Number.isFinite(one.value);

/** The missed rows that are a broken guarantee; a row of no kind is one. */
export const brokenRows = (rows) => missedRows(rows).filter((one) => !isSlow(one));
/** The missed rows that are only slow. */
export const slowRows = (rows) => missedRows(rows).filter(isSlow);

/** How fast the machine itself was: what the planting of the seed rows took. */
export const machineSaid = ({ rows, seconds } = {}) =>
  rows > 0 ? `planted ${rows} rows in ${seconds} s` : "planting not measured";

// A row that was not run is neither a pass nor a miss; a finding and a missed speed are not a miss.
const verdictOf = (one) => {
  if (one.notRun) return "not run";
  if (one.info) return "measured";
  if (one.pass) return "pass";
  if (one.finding) return "finding";
  return isSlow(one) ? "slow" : "miss";
};

/**
 * `constrained` is the reason a run shared resources it should not have (the load generator on the app's cores), or
 * nothing; a row with a `notRun` reason was not run.
 * @param {{ rows: object[], phases: object[], breakpoints?: object, bottleneck?: string | null,
 *   statements?: object[], audit?: object, previous?: object | null, machine?: object, constrained?: string }} run
 */
export function buildSummary(run) {
  const { firstRun, deltas } = compare(run, run.previous);
  const byName = new Map(deltas.map((one) => [one.name, one.delta]));
  return {
    generatedAt: new Date().toISOString(),
    machine: run.machine ?? null,
    firstRun,
    constrained: { value: Boolean(run.constrained), reason: run.constrained ?? null },
    rows: run.rows.map((one) => ({
      ...one,
      ...(run.constrained && one.floorIfConstrained
        ? { floor: `a floor, not the product's ceiling: ${run.constrained}` }
        : {}),
      verdict: verdictOf(one),
      delta: byName.get(one.name) ?? null,
    })),
    notRun: run.rows.filter((one) => one.notRun).map((one) => ({ name: one.name, reason: one.notRun })),
    phases: run.phases,
    breakpoints: run.breakpoints ?? {},
    bottleneck: run.bottleneck ?? null,
    topStatements: run.statements ?? [],
    audit: run.audit ?? { notMeasured: "not measured: the run ended before the database audit was taken" },
  };
}
