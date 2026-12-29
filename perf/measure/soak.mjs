// The soak phase: two hours of steady mixed load at half the rate the stack was found to hold, with the memory of the app, the
// worker and the database, the connections, the queue and the largest tables sampled alongside. What it concludes is in the
// pure functions here; the phase and the sampler observe. A number the run did not observe is null and is a miss.
import { spawnSync } from "node:child_process";
import { row, windowsOf, worstOf } from "./guarantees.mjs";
import { halvedRate, mixedPlan, RATE_FLOOR } from "./k6.mjs";
import { failedRow } from "./phases.mjs";
import { LIMITS } from "./summary.mjs";
import { calibrate } from "./trouble.mjs";

const SAMPLE_MS = 30_000;
const STATEMENT_TIMEOUT_MS = 5_000;
const STATS_TIMEOUT_MS = 15_000;
const MEMORY_LIMIT_MIB = 1024;
const GROWTH_SPAN_SECONDS = 600;
const OPEN_STATES = "('pending', 'claimed', 'processing', 'dispatching', 'retry_wait')";
const UNITS = { B: 1, KiB: 1024, MiB: 2 ** 20, GiB: 2 ** 30, TiB: 2 ** 40 };

/** The bytes in used part of a `docker stats` MemUsage text, such as "5.629MiB / 1.952GiB" (docker prints IEC units). */
export function parseMemoryBytes(text) {
  const found = /^\s*([\d.]+)\s*(B|KiB|MiB|GiB|TiB)\s*\//.exec(text);
  if (!found) throw new Error(`not a docker stats MemUsage: "${text}"`);
  return Number(found[1]) * UNITS[found[2]];
}

/** The largest app + worker sum over the samples that read both; null when no sample did. */
export function largestMemory(samples) {
  const sums = samples
    .filter((one) => typeof one.memory?.app === "number" && typeof one.memory?.worker === "number")
    .map((one) => one.memory.app + one.memory.worker);
  return sums.length === 0 ? null : Math.max(...sums);
}

/**
 * The soak rate and where it came from: the SOAK_RATE input, else half the held mixed rate of a committed summary of a full
 * run (a smoke summary is never used); null when neither says, and the calibration answers. An unset input arrives as "".
 */
export function soakRateOf({ input, summary }) {
  if (input !== undefined && input !== "") {
    const rate = Number(input);
    if (!Number.isInteger(rate) || rate < 1)
      throw new Error("SOAK_RATE is a whole number of sessions a second");
    return { rate, source: "input" };
  }
  const held = summary?.breakpoints?.mixed?.heldRate;
  if (summary?.machine?.scale !== "full" || typeof held !== "number") return null;
  return { rate: halvedRate(held), source: "summary" };
}

/**
 * The rows of a soak: the worst p95 and error rate over the windows against the API limits, and the largest app + worker
 * memory sum against 1 GiB. The database's memory and every growth series are reported in the phase's file, with no verdict.
 */
export function soakRows({ windows, samples, windowSeconds, note }) {
  const largest = largestMemory(samples);
  const rows = [
    {
      ...row(`soak API p95 (${windowSeconds} s windows)`, worstOf(windows, "p95"), LIMITS.p95Ms, "ms"),
      kind: "speed",
    },
    row(
      `soak API errors (${windowSeconds} s windows)`,
      worstOf(windows, "errorRate"),
      LIMITS.errorRate,
      "ratio",
    ),
    row(
      "soak app + worker memory, largest sum",
      largest === null ? null : Math.round((largest / 2 ** 20) * 10) / 10,
      MEMORY_LIMIT_MIB,
      "MiB",
    ),
  ];
  return note ? rows.map((one) => ({ ...one, note })) : rows;
}

const meanOf = (values) =>
  values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;

// The mean time of the claims run between the first and the last of these samples; null when none ran, or when the
// statistics were reset between them.
function claimTime(samples) {
  const [first, last] = [samples.at(0)?.claims, samples.at(-1)?.claims];
  const calls = (last?.calls ?? 0) - (first?.calls ?? 0);
  return calls > 0 ? (last.totalMs - first.totalMs) / calls : null;
}

const meanDead = (samples) => meanOf(samples.map((one) => one.deadTuples));

// Dead rows are a finding, not a miss: autovacuum works in growing steps.
const GROWTH = [
  {
    name: "soak dead rows, last 10 min against autovacuum's trigger",
    unit: "rows",
    of: meanDead,
    limitOf: (_, last) => meanOf(last.map((one) => one.deadLimit)),
    flags: { finding: true },
  },
  {
    name: "soak claim statement mean time, last 10 min against twice the first",
    unit: "ms",
    of: claimTime,
    limitOf: (first) => {
      const early = claimTime(first);
      return early === null ? null : 2 * early;
    },
    flags: { kind: "speed" },
  },
];

const rounded = (value) => (value === null ? null : Math.round(value * 1000) / 1000);

/**
 * Over the last ten minutes: the mean dead rows of the tables, at most the number at which autovacuum starts on them
 * (https://www.postgresql.org/docs/18/routine-vacuuming.html, 24.1.6), and the mean time of the claim statements, at most
 * twice what it was over the first ten. A soak of `seconds` too short to hold both spans is not run.
 */
export function growthRows({ samples, seconds }) {
  return GROWTH.map(({ name, unit, of, limitOf, flags }) => {
    if (seconds < 2 * GROWTH_SPAN_SECONDS)
      return {
        name,
        value: null,
        unit,
        ...flags,
        notRun: "the soak is shorter than two spans of 10 minutes",
      };
    const first = samples.filter((one) => one.second <= GROWTH_SPAN_SECONDS);
    const last = samples.filter((one) => one.second >= seconds - GROWTH_SPAN_SECONDS);
    const found = limitOf(first, last);
    const limit = found === null ? null : rounded(found);
    const value = rounded(of(last));
    return { name, value, limit, unit, pass: value !== null && limit !== null && value <= limit, ...flags };
  });
}

/** The growth of app + worker memory in MiB an hour, fitted over the samples that read both; null under two of them. */
export function memorySlope(samples) {
  const points = samples
    .filter((one) => typeof one.memory?.app === "number" && typeof one.memory?.worker === "number")
    .map((one) => [one.second / 3600, (one.memory.app + one.memory.worker) / 2 ** 20]);
  const [x, y] = [meanOf(points.map(([at]) => at)), meanOf(points.map(([, size]) => size))];
  const spread = points.reduce((sum, [at]) => sum + (at - x) ** 2, 0);
  if (spread === 0) return null;
  return rounded(points.reduce((sum, [at, size]) => sum + (at - x) * (size - y), 0) / spread);
}

/** The bytes a container uses now, or null when `docker stats` fails or takes over 15 s. */
export const memoryOf = (id) => {
  const ran = spawnSync("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", id], {
    encoding: "utf8",
    timeout: STATS_TIMEOUT_MS,
  });
  return ran.status === 0 ? parseMemoryBytes(ran.stdout) : null;
};

export const DEAD_TUPLES_SQL = `SELECT coalesce(sum(n_dead_tup), 0) AS n,
    coalesce(sum(50 + 0.2 * n_live_tup), 0) AS allowed FROM pg_stat_user_tables`;

// Every claim is a definer of its own; only the callers' statements are counted, not what runs inside them.
export const CLAIMS_SQL = String.raw`SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(total_exec_time), 0) AS total
  FROM pg_stat_statements
  WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND toplevel
    AND query ~* 'app\.[a-z_]*claim[a-z_]*\('`;

const claimsOf = ({ calls, total }) => ({ calls: Number(calls), totalMs: Number(total) });

// The database side of one sample, in one transaction whose statements are cut off after a few seconds.
async function sampleDatabase(client) {
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const count = async (sql) =>
      Object.fromEntries((await client.query(sql)).rows.map((one) => [one.name, Number(one.n)]));
    const dead = (await client.query(DEAD_TUPLES_SQL)).rows[0];
    const found = {
      connections: await count(
        "SELECT coalesce(state, 'none') AS name, count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() GROUP BY 1",
      ),
      operations: await count(
        `SELECT state AS name, count(*)::int AS n FROM app.operations WHERE state IN ${OPEN_STATES} GROUP BY 1`,
      ),
      tables: await count(
        "SELECT relid::regclass::text AS name, pg_total_relation_size(relid) AS n FROM pg_stat_user_tables ORDER BY 2 DESC LIMIT 10",
      ),
      deadTuples: Number(dead.n),
      deadLimit: Number(dead.allowed),
      claims: claimsOf((await client.query(CLAIMS_SQL)).rows[0]),
    };
    await client.query("COMMIT");
    return found;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Every 30 s: the memory of the stack's containers, and the database's connections, open operations and ten largest tables.
 * A sample that fails is kept with its error, so a gap in the series is explained and never silent. `stop()` answers the series.
 */
function startSoakSampler({ containers, client, now = Date.now }) {
  const began = now();
  const series = [];
  const take = async () => {
    const at = { second: Math.round((now() - began) / 1000) };
    try {
      const memory = Object.fromEntries(Object.entries(containers).map(([name, id]) => [name, memoryOf(id)]));
      series.push({ ...at, memory, ...(await sampleDatabase(client)) });
    } catch (error) {
      series.push({ ...at, error: String(error.message).slice(0, 200) });
    }
  };
  let running = take();
  const timer = setInterval(() => {
    running = running.then(take);
  }, SAMPLE_MS);
  return {
    async stop() {
      clearInterval(timer);
      await running;
      return series;
    },
  };
}

const stagesOf = ({ stageSeconds, stages }, rate) =>
  Array.from({ length: stages }, () => ({ duration: `${stageSeconds}s`, target: rate }));

/**
 * The rate the soak and the neighbour phase run at, once: the input or a committed full summary, else half of the rate the
 * calibration holds (the recovery phase's search). It is written to `world.soak` and to the summary's machine.
 */
export async function chooseSoakRate(run, world) {
  const given = soakRateOf({ input: process.env.SOAK_RATE, summary: world.previousSummary });
  const found = given ?? (await calibrated(world));
  world.soak = found;
  run.soakRate = { rate: found.rate, source: found.source };
  run.write("soak-rate.json", found);
}

async function calibrated(world) {
  const tried = await calibrate(world);
  return {
    rate: halvedRate(tried.at(-1).rate),
    source: "calibration",
    held: tried.at(-1).held,
    tried: tried.map(({ rate, held }) => ({ rate, held })),
  };
}

// The soak's rate is half of a calibrated one; when no candidate held down to the floor the rate is not one known to hold.
const heldNote = (world) =>
  world.soak.held === false
    ? `no calibration rate held the limits down to ${RATE_FLOOR} a second, so the soak ran at ${world.soak.rate} a second without a rate known to hold`
    : undefined;

/**
 * Steady mixed load for the scale's stages of `stageSeconds` at `world.soak.rate`, `abort: false`: the first stage ramps up from
 * one a second, so its window carries lighter load. k6 and the sampler stop whatever happens.
 */
export async function soakPhase(run, world) {
  const { soak } = run.scale;
  const { rate, source } = world.soak ?? {};
  if (!rate) throw new Error("there is no soak rate: the rate phase did not complete");
  const sampler = startSoakSampler({
    containers: { app: world.app, worker: world.worker, database: world.database },
    client: world.watch,
  });
  let result = null;
  let series = [];
  let failure = null;
  try {
    result = await world.k6Invoke({
      scenario: "soak",
      plan: mixedPlan({ stages: stagesOf(soak, rate) }),
      abort: false,
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    series = await sampler.stop();
    world.stopK6("soak");
    // The sampler's series is kept whatever ends the run, with a failed row when k6 did not finish.
    const windows = result ? windowsOf(result, soak.stageSeconds) : [];
    const samples = series.filter((one) => !one.error);
    const databaseMemory = samples.map((one) => one.memory.database).filter((one) => typeof one === "number");
    run.write("soak.json", {
      rate,
      source,
      stageSeconds: soak.stageSeconds,
      windows,
      databaseMemoryLargest: databaseMemory.length === 0 ? null : Math.max(...databaseMemory),
      memorySlopeMiBPerHour: memorySlope(samples),
      series,
      ...(failure ? { failed: failure.message } : {}),
    });
    if (failure) run.rows.push(failedRow("soak", failure.message));
    else
      run.rows.push(
        ...soakRows({ windows, samples, windowSeconds: soak.stageSeconds, note: heldNote(world) }),
        ...growthRows({ samples, seconds: soak.stageSeconds * soak.stages }),
      );
  }
}
