// What the guarantees suite concludes from what it observed: pure functions over rows, so the verdicts are testable without
// a stack. The phases that observe are in `trouble.mjs`. A value that was not observed is null and is a miss, never a pass.
import { LIMITS } from "./summary.mjs";

// The late-publish window of a workspace defaults to two hours.
export const LATE_WINDOW_SECONDS = 7200;
const WINDOW_SECONDS = 10;
const DRAIN_LIMIT_SECONDS = 300;
const HOLD_RULE = { host: "discord.com", method: "POST", path: "/api/webhooks/" };

export const row = (name, value, limit, unit) => ({
  name,
  value,
  limit,
  unit,
  pass: typeof value === "number" && value < limit,
});

// A time bound is a finding row: it is measured and reported, and a miss of it never breaks a guarantee. One marked
// `warns` is also named in the run's verdicts when it is missed.
const finding = (one) => ({ ...one, finding: true });

/** The due-time burst: how late each publish started against the window, that every post was published, and the posts that were missed or failed. */
export function burstRows({
  lateness,
  scheduled,
  published,
  missed,
  failed,
  windowSeconds = LATE_WINDOW_SECONDS,
}) {
  const started = lateness?.n ?? null;
  return [
    ...["p50", "p95", "max"].map((one) =>
      finding(row(`burst lateness ${one}`, lateness?.[one] ?? null, windowSeconds, "s")),
    ),
    {
      name: "burst started",
      value: started,
      expected: scheduled,
      unit: "posts",
      pass: started === scheduled,
    },
    {
      name: "burst published",
      value: published,
      expected: scheduled,
      unit: "posts",
      pass: published === scheduled,
    },
    row("burst missed", missed, 1, "posts"),
    row("burst failed", failed, 1, "posts"),
  ];
}

const MAX_LISTED = 20;

// What each simulator stored, by network: a text sent to two networks is one post on each.
const storedTexts = (seen) =>
  Object.entries(seen).map(([network, { effects, stored = [] }]) => {
    const times = Map.groupBy(stored, (post) => post.text);
    const repeats = [...times]
      .filter(([, posts]) => posts.length > 1)
      .map(([text, posts]) => ({ network, text, count: posts.length }));
    return { network, effects, posts: stored.length, texts: times.size, repeats };
  });

// For a run whose every post has a text of its own, a text stored twice is a second send whatever the counts say.
function textFailures(networks) {
  const blind = networks
    .filter((one) => one.effects > 0 && one.posts === 0)
    .map((one) => `${one.network}: ${one.effects} effects but no stored post to read`);
  const repeats = networks.flatMap((one) => one.repeats);
  if (repeats.length === 0) return blind;
  const listed = repeats
    .slice(0, MAX_LISTED)
    .map((one) => `${one.network} "${one.text}" x${one.count}`)
    .join(", ");
  return [...blind, `${repeats.length} texts stored more than once: ${listed}`];
}

/**
 * Nothing is published twice, from both sides: no operation has two commit attempts that may have taken effect
 * (`doubleOps`), no simulator saw more effects than there are operations that may have taken effect, and, where nothing
 * was disturbed (`exact`), the effects the simulators saw are the published variants.
 */
export function neverTwiceRow(label, counts) {
  const { effects, effectOps, published, doubleOps, exact, networks = [] } = counts;
  const stored = storedTexts(counts.seen ?? {});
  const perNetwork = networks
    .map((one) => `${one.network}: ${one.effects} effects for ${one.operations} operations`)
    .join("; ");
  const failures = [
    ...(doubleOps.length > 0
      ? [`${doubleOps.length} operations with two attempts that may have taken effect`]
      : []),
    ...(effects > effectOps
      ? [`${effects} simulator effects for ${effectOps} operations that may have taken effect`]
      : []),
    ...(effects > effectOps && perNetwork ? [perNetwork] : []),
    ...(exact && effects !== published
      ? [`${effects} simulator effects but ${published} published variants`]
      : []),
    ...(counts.ownTexts ? textFailures(stored) : []),
  ];
  return {
    name: `${label} never twice`,
    value: failures.length,
    limit: 1,
    unit: "violations",
    pass: failures.length === 0,
    failures,
    effects,
    effectOps,
    published,
    stored: Object.fromEntries(stored.map(({ network, posts, texts }) => [network, { posts, texts }])),
  };
}

/** The operations where a commit attempt follows a commit attempt whose effect was `possible`, from the attempts of every operation. */
export function resentAfterPossible(attempts) {
  const resent = new Set();
  const seen = new Set();
  for (const one of attempts
    .filter((each) => each.step === "commit")
    .toSorted((a, b) => a.number - b.number)) {
    if (seen.has(one.operation)) resent.add(one.operation);
    if (one.effect === "possible") seen.add(one.operation);
  }
  return [...resent];
}

export const neverResentRow = (resent) => ({
  name: "never resent",
  value: resent.length,
  limit: 1,
  unit: "operations",
  pass: resent.length === 0,
  resent,
});

/** A phase that disturbs the stack proves nothing about the ledger unless something was committed after the disturbance ended. */
export const commitsAfterRow = (label, count) => ({
  name: `${label} commits after the disturbance`,
  value: count,
  limit: 1,
  unit: "attempts",
  pass: typeof count === "number" && count >= 1,
});

const worst = (list) => (list.length === 0 ? null : Math.max(...list));

/**
 * The windows of a mixed k6 result, one per stage of `stageSeconds` (ten by default): for each the worst p95 and error rate of
 * the scenarios that planned sessions in it. One that planned some and answered none leaves both unobserved.
 */
export function windowsOf(result, stageSeconds = WINDOW_SECONDS) {
  const lists = Object.values(result.scenarios).map((one) => one.stages);
  return lists[0].map((_, at) => {
    const planned = lists.map((stages) => stages[at]).filter((one) => one.target !== 0);
    const answered = planned.every((one) => one.requests > 0) ? planned : [];
    return {
      start: at * stageSeconds,
      p95: worst(answered.map((one) => one.p95)),
      errorRate: worst(answered.map((one) => one.failureRate)),
    };
  });
}

// A figure that is null or no number was not observed, so its window is not a good one.
const bad = (one, limits) =>
  !Number.isFinite(one.p95) ||
  !Number.isFinite(one.errorRate) ||
  one.p95 >= limits.p95Ms ||
  one.errorRate >= limits.errorRate;

// One good window between bad ones is chance, not recovery.
const WINDOWS_HELD = 3;

/**
 * Seconds from `since` until p95 and errors are back under the limits, from windows of {start, p95, errorRate} in seconds
 * from the start of the run: the first of three good windows in a row after the first bad one that the disturbance caused.
 * No bad window is no visible impact; a run that never came back answers null.
 */
export function recoveredAfter(windows, since, limits = LIMITS) {
  const after = windows.filter((one) => one.start + WINDOW_SECONDS > since);
  const worst = after.findIndex((one) => bad(one, limits));
  if (worst === -1) return { seconds: 0, impact: false };
  const held = (from) =>
    from + WINDOWS_HELD <= after.length &&
    after.slice(from, from + WINDOWS_HELD).every((one) => !bad(one, limits));
  const back = after.find((_, at) => at > worst && held(at));
  return back ? { seconds: back.start - since, impact: true } : null;
}

/**
 * `recoveredAfter`, told apart from a span that ended too early to show a return: a last bad window followed by some good
 * ones, but too few, answers why the figure was not judged instead of null.
 */
export function returnAfter(windows, since, limits = LIMITS) {
  const found = recoveredAfter(windows, since, limits);
  if (found) return found;
  const good = windows.length - 1 - windows.findLastIndex((one) => bad(one, limits));
  if (good === 0) return null;
  const seen = `${good} good window${good === 1 ? "" : "s"} seen after the last slow or failing one`;
  return { notRun: `${seen}, ${WINDOWS_HELD} are needed` };
}

// A calibrated rate leaves room: its worst window may use at most this share of the p95 limit.
const CALIBRATION_SHARE = 0.8;

/** Windows that all answered, the worst p95 at most 80 percent of the limit and no error rate at the limit: the stack carries that rate with room to spare. */
export const calibrationHeld = (windows) =>
  windows.length > 0 &&
  windows.every(
    (one) =>
      one.p95 !== null &&
      one.errorRate !== null &&
      one.p95 <= LIMITS.p95Ms * CALIBRATION_SHARE &&
      one.errorRate < LIMITS.errorRate,
  );

/** The windows that ended before the kill, planned at `killSeconds` from the start of the run. */
const windowsBefore = (windows, killSeconds) =>
  windows.filter((one) => one.start + WINDOW_SECONDS <= killSeconds);

/**
 * How long the API took to be back after the worker was killed at `killed` seconds, judged on the windows up to the
 * database restart at `restarted`, leaving out the last window before it: the restart's first moments already reach the
 * API in a window that ends just before the restart.
 */
export const workerBackAfter = (windows, killed, restarted) =>
  returnAfter(windowsBefore(windows, restarted - WINDOW_SECONDS), killed);

// The value at `share` of the sorted list, interpolated between its two nearest members.
function quantile(values, share) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = share * (sorted.length - 1);
  const low = Math.floor(at);
  return sorted[low] + (sorted[Math.min(low + 1, sorted.length - 1)] - sorted[low]) * (at - low);
}

// One scenario over the stages it answered in: the p95 of their p95s and the share of requests that failed; null for both when none answered.
function periodOf(stages) {
  const answered = stages.filter((one) => one.requests > 0);
  if (answered.length === 0) return { p95: null, errorRate: null };
  const requests = answered.reduce((sum, one) => sum + one.requests, 0);
  return {
    p95: quantile(
      answered.map((one) => one.p95),
      0.95,
    ),
    errorRate: answered.reduce((sum, one) => sum + one.failureRate * one.requests, 0) / requests,
  };
}

/**
 * The period before the disturbance, judged as one: the worst scenario's p95 over every window that ended before the kill
 * (the p95 of the windows' p95s) and its error rate, against the limits. With 20 windows or more a single window over the
 * limit does not fail it; with fewer the statistic nears the worst window, so one slow window can still fail a short period.
 */
export function baselineRow(result, killSeconds) {
  const count = Math.floor(killSeconds / WINDOW_SECONDS);
  const periods = Object.values(result.scenarios).map((one) => periodOf(one.stages.slice(0, count)));
  const complete = periods.length > 0 && periods.every((one) => one.p95 !== null);
  return finding({
    warns: true,
    name: "recovery baseline held before the kill",
    value: complete ? worst(periods.map((one) => one.p95)) : null,
    limit: LIMITS.p95Ms,
    unit: "ms",
    errorRate: complete ? worst(periods.map((one) => one.errorRate)) : null,
    pass: complete && periods.every((one) => one.p95 < LIMITS.p95Ms && one.errorRate < LIMITS.errorRate),
  });
}

/**
 * The recovery rows: how long the API took to be back after the worker was killed and after the database restarted, and the
 * first claim after the worker started. With a `notRun` reason the two back-to-normal rows are not run, not missed; so is
 * one of them whose own judgement carries a reason.
 */
export function recoveryRows({ workerBack, firstClaimSeconds, databaseBack, notRun = null }) {
  // A return that took long is a finding; one that never came is a missed guarantee, because the stack never recovered.
  const recorded = (name, back) => {
    const why = notRun ?? back?.notRun;
    if (why) return finding({ name, value: null, notRun: why });
    const { seconds: value = null, impact } = back ?? {};
    const one = {
      name,
      value,
      unit: "s",
      pass: typeof value === "number",
      ...(impact === undefined ? {} : { impact }),
      ...(impact === false ? { detail: "never left the limits" } : {}),
    };
    return typeof value === "number" ? finding(one) : one;
  };
  return [
    recorded("recovery worker back to normal", workerBack),
    {
      name: "recovery worker first claim after start",
      value: firstClaimSeconds,
      unit: "s",
      pass: typeof firstClaimSeconds === "number",
    },
    recorded("recovery database back to normal", databaseBack),
  ];
}

const ARMS = [
  { kind: "respond", status: 429, retryAfter: "2" },
  { kind: "respond", status: 503 },
];

/**
 * What the control listener is told at second `at` of the fault. The next commit to the faulted network is armed to answer
 * 429 with a retry-after or 503 in turn, but only when the network has seen a request since the last arm (`requests` against
 * `armedAtRequests`), so at most one arm is ever waiting and none is left to fail the queue's drain after the release. One
 * stretch of its posts is held, and the fault ends released.
 */
export function faultStep({ at, seconds, holdAt, holdSeconds, requests, armedAtRequests, arms }) {
  const arm = at < seconds && (armedAtRequests === null || requests > armedAtRequests);
  const calls = [
    ...(arm
      ? [{ do: "arm", provider: "discord", operation: "commit", fault: ARMS[arms % ARMS.length] }]
      : []),
    ...(at === holdAt ? [{ do: "hold", rule: HOLD_RULE }] : []),
    ...(at === holdAt + holdSeconds || at === seconds ? [{ do: "hold", rule: null }] : []),
  ];
  return { calls, armed: arm };
}

/** The fault landed when the faulted network's commits were really answered 429 or 503; `byStatus` counts each from the ledger. */
export function faultLandedRow(byStatus) {
  const total = Object.values(byStatus).reduce((sum, count) => sum + count, 0);
  return {
    name: "fault answers served by the fault",
    value: total,
    limit: 1,
    unit: "answers",
    pass: total > 0,
  };
}

export const worstOf = (windows, key) =>
  windows.length === 0 || windows.some((one) => one[key] === null)
    ? null
    : Math.max(...windows.map((one) => one[key]));

/** The fault rows: the second network's publish p95 and the API's worst p95 and error rate over the windows of the fault. */
export function faultRows({ other, windows }) {
  return [
    finding(row("fault other network publish p95", other?.p95Seconds ?? null, LATE_WINDOW_SECONDS, "s")),
    finding(row("fault API p95", worstOf(windows, "p95"), LIMITS.p95Ms, "ms")),
    row("fault API errors", worstOf(windows, "errorRate"), LIMITS.errorRate, "ratio"),
  ];
}

/**
 * The open operations that are due, by state. Each row is the state, how many are open and how many of those wait for a
 * next attempt that has not come: the product's back-off ladder is by design, so an operation waiting out a step is not late.
 */
export function dueOpen(rows) {
  const due = Object.entries(
    Object.fromEntries(rows.map(([state, open, waiting]) => [state, Number(open) - Number(waiting)])),
  ).filter(([, count]) => count > 0);
  return Object.fromEntries(due);
}

/**
 * How long the oldest due operation of each state has waited unclaimed, in seconds, from the rows of `dueOpen` with a fifth
 * column: a state with no due operation has an empty one and is left out. A due retry is claimed by the first tick after
 * its time, so a wait well over the tick's period is a late claim.
 */
export const oldestDue = (rows) =>
  Object.fromEntries(
    rows
      .filter(([, , , , age]) => age !== undefined && age !== "")
      .map(([state, , , , age]) => [state, Number(age)]),
  );

/**
 * The queue drained when a sample taken after the release shows no due operation open, within five minutes of it. Each sample is
 * the seconds since the release and the due count by state (`dueOpen`); the value is the first empty sample's time, null when none was.
 */
export function drainRow({ samples }) {
  const empty = samples.find((one) => Object.values(one.open).every((count) => count === 0));
  const seconds = empty ? empty.seconds : null;
  return finding({
    warns: true,
    name: "fault queue drained after release",
    value: seconds,
    limit: DRAIN_LIMIT_SECONDS,
    unit: "s",
    pass: seconds !== null && seconds <= DRAIN_LIMIT_SECONDS,
  });
}
