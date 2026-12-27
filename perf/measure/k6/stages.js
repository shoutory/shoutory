// Stage arithmetic of the load script and its judges. It imports nothing from k6, so the script, the runner and their
// tests load the same code.

// Under this many requests a p95 is one of the few slowest answers, so the median is held to the same limit.
export const P95_REQUESTS = 100;
export const figureOf = (stage) => (stage.requests < P95_REQUESTS ? "median" : "p95");

// The generator rounds each interval, so a little under the plan is still the plan.
export const PLANNED_SHARE = 0.95;

// The longest a session holds a VU, in seconds: browsing pauses twice for up to three seconds, the others only wait for
// answers.
export const SESSION_SECONDS = { browsing: 8 };
export const DEFAULT_SESSION_SECONDS = 3;

const REQUESTS_PER_ITERATION = { browsing: 3, scheduling: 2, publishing: 2, uploads: 3 };

const seconds = (text) => {
  const [, number, unit] = /^(\d+)(s|m)$/.exec(text);
  return Number(number) * (unit === "m" ? 60 : 1);
};

/** The second at which each stage ends, counted from the start of the run. */
export function endsOf(stages) {
  let elapsed = 0;
  return stages.map((stage) => {
    elapsed += seconds(stage.duration);
    return elapsed;
  });
}

/** The stage a moment falls in: the first whose end is after it, and the last one once the run is past its end. */
export function stageAt(ends, elapsedSeconds) {
  const at = ends.findIndex((end) => elapsedSeconds < end);
  return at === -1 ? ends.length - 1 : at;
}

/** The rate a ramp starts from: one a second, or the first stage's own rate where that is lower. */
export const startRate = (stages) => Math.min(1, stages[0]?.target ?? 1);

// An arrival-rate stage goes in a straight line from the rate before it.
const rateBefore = (stages, at) => (at === 0 ? startRate(stages) : stages[at - 1].target);

/** The iterations each stage of a ramping plan asks for. */
export const rampArrivals = (stages) =>
  stages.map((stage, at) => ((rateBefore(stages, at) + stage.target) / 2) * seconds(stage.duration));

// The seconds into a stage at which its climbing rate has started `wanted` iterations.
function secondsUntil(wanted, from, to, duration) {
  const climb = (to - from) / (2 * duration);
  return climb === 0 ? wanted / from : (Math.sqrt(from * from + 4 * climb * wanted) - from) / (2 * climb);
}

/**
 * k6's abort rules of one scenario, one pair a stage. k6 counts `delayAbortEval` from the start of the run, so each delay
 * is the stage's start, the time its rate needs for the iterations of 100 requests and one session for their answers. A
 * stage that plans fewer has no latency rule, and its failures are looked at when it ends.
 */
export function thresholdsFor(name, stages, { p95Ms, errorRate }) {
  const perIteration = REQUESTS_PER_ITERATION[name] ?? 1;
  const settle = SESSION_SECONDS[name] ?? DEFAULT_SESSION_SECONDS;
  const wanted = P95_REQUESTS / perIteration;
  const ends = endsOf(stages);
  const planned = rampArrivals(stages);
  return Object.fromEntries(
    stages.flatMap((stage, at) => {
      const duration = seconds(stage.duration);
      const judged = planned[at] >= wanted;
      const until = judged ? secondsUntil(wanted, rateBefore(stages, at), stage.target, duration) : duration;
      // The square root can leave a whole number of seconds a hair above itself.
      const after = Math.min(duration, Math.ceil(until + settle - 1e-6));
      const delayAbortEval = `${ends[at] - duration + after}s`;
      const rule = (threshold) => [{ threshold, abortOnFail: true, delayAbortEval }];
      return [
        ...(judged ? [[`${name}_latency_stage_${at}`, rule(`p(95)<${p95Ms}`)]] : []),
        [`${name}_failure_stage_${at}`, rule(`rate<${errorRate}`)],
      ];
    }),
  );
}

/**
 * A scenario's numbers beside each stage of its plan, from the metrics of k6's summary. k6 leaves out a metric that got no
 * sample, so a stage the load was stopped before is one with no request.
 */
export function stageFigures(metrics, name, { stages, totals }) {
  return stages.map((stage, at) => {
    const values = (metric) => metrics[`${name}_${metric}_stage_${at}`]?.values;
    const count = (metric) => values(metric)?.count ?? 0;
    const failures = values("failure");
    const requests = failures ? failures.passes + failures.fails : 0;
    return {
      target: stage.target,
      total: totals ? totals[at] : stage.target,
      duration: stage.duration,
      requests,
      p95: requests === 0 ? null : values("latency")["p(95)"],
      median: requests === 0 ? null : values("latency").med,
      failureRate: requests === 0 ? null : failures.rate,
      iterations: count("iterations"),
      limited: count("limited"),
      unanswered: count("unanswered"),
      late: count("late"),
      slow: count("slow"),
      gaveUp: count("gave_up"),
      retries: count("retries"),
      dropped: 0,
    };
  });
}

// A step of a ramp short of this share of its plan did not put its load on the app.
const SHORT_SHARE = 0.01;

/**
 * The stages with `dropped`: what a stage that ran to its end did not start of its plan, when that is 1 percent of it or
 * more. One session is never a shortfall: the generator rounds each interval.
 */
export function withShortfall(stages, ranSeconds, { users = false } = {}) {
  const ends = endsOf(stages);
  const planned = users ? [] : rampArrivals(stages);
  return stages.map((stage, at) => {
    const missing = users ? 0 : Math.floor(planned[at] + 1e-6) - stage.iterations;
    const short = ends[at] <= ranSeconds && missing > 1 && missing >= planned[at] * SHORT_SHARE - 1e-6;
    return { ...stage, dropped: short ? missing : 0 };
  });
}
