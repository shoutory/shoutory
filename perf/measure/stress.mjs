// What the stress suites conclude from what a case observed: pure functions over plain data, so every verdict is testable
// without a stack. Each rule of a case is one row that lists what broke it; a rule with nothing to look at is broken too.
// A case whose start was not steady has one row, not run.
import { EXPIRED_TABLES } from "./expired-rows.mjs";
import { drainRow, recoveredAfter, windowsOf } from "./guarantees.mjs";
import { ANSWER_LIMIT_MS } from "./k6/answer.js";
import { figureOf, P95_REQUESTS, PLANNED_SHARE } from "./k6/stages.js";
import { row, rule, slow as slowRow, when } from "./stress-row.mjs";
import { FAULT_RULES } from "./stress-rules-f.mjs";
import { LIMITS } from "./summary.mjs";

const WINDOW_SECONDS = 10;
// The windows judged before a fault, and the good ones in a row that count as back.
const WINDOWS = 3;
const BACK_LIMIT_SECONDS = 60;
const BACK_FLOOR_MS = 150;
const STREAMS = 1000;
const STREAMS_BACK_SECONDS = 120;
// Where an accepted post may be once the case is over.
const ENDS = new Set(["published", "due", "unknown_external_state", "needs_human"]);
const SAVE_ANSWERS = new Set(["200", "409", "412", "428"]);
const API_COPIES = 2;
export const WORKER_COPIES = 2;
// The API and the worker copies, each stopped and killed.
const RESTARTS = (API_COPIES + WORKER_COPIES) * 2;
const PAUSES = 2;
// One of each fault on a link: reset, timeout, latency and disabled.
const NETWORK_FAULTS = 4;
// Fifty reads a second for twenty seconds is a thousand; half of it shows the lock was held under load.
const LOCKED_READS = 500;
const CLAIM_LEASE_SECONDS = 300;
// How long after its network's rate allows it a line's last post may still leave.
const LINE_SECONDS = 60;
const EVENTS = 60;
// Unknown callers, the readiness probe, a portal session's media and the authorize page.
const FLOODS = 4;
const SLOW_CLIENTS = 1000;
const SOCKETS_LEFT_OVER = 20;
const MEMORY_LIMIT_MIB = 1024;
const PRINCIPAL_LIMITS = ["api_key", "api_user", "session_user"];
const VIRTUAL_USERS = 200;

/**
 * A scenario's windows. The figure judged stands in `p95`, the field the shared recovery rule reads, and `figure` names
 * it. A load stopped early has stages it never reached, or left before an answer: those are no windows.
 */
function scenarioWindows(result, name, { stages }) {
  const ran = (result.load.raw?.state.testRunDurationMs ?? Number.POSITIVE_INFINITY) / 1000;
  const judged = stages.map((stage) => ({ ...stage, p95: stage[figureOf(stage)] }));
  return windowsOf({ scenarios: { [name]: { stages: judged } } })
    .map((window, at) => ({ ...window, figure: figureOf(stages[at]) }))
    .filter((window) => window.p95 !== null || window.start + WINDOW_SECONDS <= ran);
}

const figuresOf = (windows) => [...new Set(windows.map((window) => window.figure))].sort().join(" and ");

const under = (window, limits) =>
  window.p95 !== null && window.p95 < limits.p95Ms && window.errorRate < limits.errorRate;

// The three windows just before the fault of each scenario.
const before = (result, name, one) => {
  const to = Math.floor(result.fault.began / WINDOW_SECONDS);
  return scenarioWindows(result, name, one).slice(Math.max(0, to - WINDOWS), to);
};

function unsteady(result) {
  for (const [name, one] of Object.entries(result.load.scenarios)) {
    const windows = before(result, name, one);
    if (windows.length < WINDOWS) return `${name} has no three windows before the fault`;
    if (!windows.every((window) => under(window, LIMITS)))
      return `${name} was outside the limits before the fault`;
  }
  return result.overdue > 0 ? `${result.overdue} operations were over a minute past their time` : null;
}

// Back is measured against the scenario's own figure before the fault, so a fast one cannot slow tenfold unseen.
function recovery(result, name, one) {
  const own = Math.max(...before(result, name, one).map((window) => window.p95));
  const limits = {
    p95Ms: Math.min(LIMITS.p95Ms, Math.max(BACK_FLOOR_MS, 2 * own)),
    errorRate: LIMITS.errorRate,
  };
  const windows = scenarioWindows(result, name, one);
  return { own, limits, windows, back: recoveredAfter(windows, result.fault.ended, limits) };
}

/**
 * A scenario whose windows are all small is judged by medians, so its tail is judged over all the requests from `from`,
 * in seconds: their p95 is under the limit when fewer than one in twenty are at or over it.
 */
function tailRows(name, { stages }, windows, from) {
  if (windows.length === 0 || windows.some((window) => window.figure === "p95")) return [];
  const tail = from === null ? [] : stages.slice(Math.ceil(from / WINDOW_SECONDS));
  const requests = tail.reduce((sum, stage) => sum + stage.requests, 0);
  const counted = tail.every((stage) => Number.isFinite(stage.slow));
  const slowRequests = tail.reduce((sum, stage) => sum + (stage.slow ?? 0), 0);
  const unjudged = [
    ...when(from === null, "never back, so there is no recovery point"),
    ...when(!counted, "the slow requests were not counted"),
    ...when(from !== null && requests < P95_REQUESTS, `only ${requests} requests, under 100: not judged`),
  ];
  const extra = { requests, slow: slowRequests, fromSeconds: from };
  const judged = row(`${name} tail was judged`, unjudged, extra);
  if (unjudged.length > 0) return [judged];
  const within = when(
    slowRequests * 20 >= requests,
    `${slowRequests} of ${requests} requests over the limit`,
  );
  return [judged, slowRow(`${name} tail within the limits`, within, extra)];
}

function recoveredTail(result, name, one) {
  const { windows, back } = recovery(result, name, one);
  return tailRows(name, one, windows, back === null ? null : result.fault.ended + back.seconds);
}

function backRow(result, name, one) {
  const { own, limits, windows, back } = recovery(result, name, one);
  const after = windows.filter((window) => window.start >= result.fault.ended);
  // Errors still over their limit are a fault; only a figure that was slow to come back is a speed.
  const answering = recoveredAfter(windows, result.fault.ended, {
    ...limits,
    p95Ms: Number.POSITIVE_INFINITY,
  });
  const slowToAnswer = !(answering?.seconds <= BACK_LIMIT_SECONDS);
  // A first quiet spell is not the end of it: errors that return before the recovery point break it too.
  const returned = after.find((window) => {
    const since = window.start - result.fault.ended;
    return since > BACK_LIMIT_SECONDS && since < back?.seconds && !(window.errorRate < limits.errorRate);
  });
  const failing = slowToAnswer || returned !== undefined;
  const violations = [
    ...when(after.length < WINDOWS, `${after.length} windows after the fault`),
    ...when(back === null, "never back"),
    ...when(
      slowToAnswer,
      answering ? `errors over the limit ${answering.seconds} s after` : "errors never fell",
    ),
    ...when(returned !== undefined, `errors over the limit at ${returned?.start} s`),
  ];
  return [
    row(`${name} back to normal`, violations, {
      seconds: back?.seconds ?? null,
      judgedBy: figuresOf(windows),
      beforeMs: own,
      limitMs: limits.p95Ms,
    }),
    slowRow(
      `${name} back within 60 s`,
      when(!failing && back?.seconds > BACK_LIMIT_SECONDS, `back after ${back?.seconds} s`),
    ),
  ];
}

const inCut = (cuts, stage) =>
  cuts.some(([from, to]) => stage * WINDOW_SECONDS < to && (stage + 1) * WINDOW_SECONDS > from);

function unansweredRow(result) {
  const own = result.requests
    .filter((one) => one.ms > ANSWER_LIMIT_MS || (one.status === 0 && !(one.cut && one.retried)))
    .map((one) => `${one.what}: ${one.status} after ${one.ms} ms`);
  const load = Object.entries(result.load.scenarios).flatMap(([name, { stages }]) =>
    stages.flatMap((stage, at) =>
      // A first window that only brings the users in is not judged.
      at < (result.warmUp ?? 0)
        ? []
        : [
            ...when(stage.late > 0, `${name}: ${stage.late} requests over the limit in stage ${at}`),
            ...when(
              stage.unanswered > 0 && !inCut(result.cuts, at),
              `${name}: ${stage.unanswered} requests with no answer in stage ${at}`,
            ),
          ],
    ),
  );
  return rule("every request is answered", [...own, ...load]);
}

const holding = (list, marker) => list.filter((one) => one.text.includes(marker));
const postsOf = (result, marker) => result.posts.filter((one) => one.marker === marker);
const sentNone = (result) => when(result.sent.length === 0, "no marker was sent");

function markerRows(result) {
  return [
    rule("marker on one post", [
      ...sentNone(result),
      ...result.sent
        .filter((one) => postsOf(result, one.marker).length > 1)
        .map((one) => `${one.marker} is on ${postsOf(result, one.marker).length} posts`),
    ]),
    rule("marker received once", [
      ...sentNone(result),
      ...result.sent
        .filter((one) => holding(result.received, one.marker).length > 1)
        .map((one) => `${one.marker} was received twice`),
    ]),
    // With "marker received once" above: a published post was received exactly once.
    rule("a published post was received", [
      ...sentNone(result),
      ...result.posts
        .filter((one) => one.state === "published" && holding(result.received, one.marker).length === 0)
        .map((one) => `${one.marker} is published and no network received it`),
    ]),
    rule("accepted posts are accounted for", [
      ...sentNone(result),
      ...result.sent
        .filter((one) => one.accepted)
        .flatMap(({ marker }) => {
          const posts = postsOf(result, marker);
          if (posts.length === 0) return [`${marker} is on no post`];
          return posts.filter((one) => !ENDS.has(one.state)).map((one) => `${marker} ended ${one.state}`);
        }),
    ]),
  ];
}

// What belongs to the organizations other than `org`: their ids and their markers.
const foreign = (result, org) => [
  ...Object.entries(result.ids).flatMap(([owner, ids]) => (owner === org ? [] : ids)),
  ...result.sent.filter((one) => one.org !== org).map((one) => one.marker),
];

const leaks = (result, texts) =>
  texts.flatMap(({ org, text }) =>
    foreign(result, org)
      .filter((value) => text.includes(value))
      .map((value) => `${org} got ${value}`),
  );

const leakRows = (result) => [
  rule("no answer holds another organization's data", [
    ...when(result.answers.length === 0, "no answer was read"),
    ...leaks(result, result.answers),
  ]),
  rule("no network got another organization's text", [
    ...when(result.received.length === 0, "no text was received"),
    ...leaks(result, result.received),
  ]),
];

// `waiting` retries whose time is still to come are not open, and are listed in the case's file.
function drainedRow(result) {
  const drained = drainRow({ samples: result.queue });
  const last = JSON.stringify(result.queue.at(-1)?.open ?? "no sample");
  return row("queue drained", when(!drained.pass, `still open: ${last}`), { seconds: drained.value });
}

// A queue can look drained between two tries, so what still waits at the end of the samples is judged too.
function waitingRow(result) {
  const waiting = result.queue.at(-1)?.waiting;
  return row(
    "nothing left waiting to be tried again",
    when(waiting !== 0, `still waiting: ${waiting ?? "no sample"}`),
  );
}

const each = (counts, copies, what) => [
  ...when(Object.keys(counts).length < copies, `only ${Object.keys(counts).length} copies were read`),
  ...Object.entries(counts)
    .filter(([, count]) => !(count > 0))
    .map(([copy]) => `${copy} ${what}`),
];

const contention = (result) => [
  rule("each api answered", each(result.apiAnswers, API_COPIES, "answered nothing")),
  rule("each worker made an attempt", each(result.workerAttempts, WORKER_COPIES, "made no attempt")),
  rule("a stale save was refused", when(!(result.saves[412] > 0), "no save answered 412")),
  rule(
    "a save is answered 200, 409, 412 or 428",
    Object.keys(result.saves)
      .filter((status) => !SAVE_ANSWERS.has(status))
      .map((status) => `${result.saves[status]} saves answered ${status}`),
  ),
  rule(
    "one version chain",
    when(
      result.versions.length === 0 || result.versions.some((one, at) => one !== result.versions[0] + at),
      `the versions are ${result.versions.join(", ") || "none"}`,
    ),
  ),
  rule("no lease taken twice", result.leasedTwice ?? ["not recorded"]),
];

// The moves of the seed table that begin a hold (claim_operations, claim_reconciles); claim_polls keeps the state and
// takes a lease, which the sweep of an ended one does not.
const CLAIMS = new Set([
  "pending claimed",
  "unknown_external_state reconciling",
  "unknown_external_state needs_human",
]);
const POLLED = new Set(["processing", "provider_accepted"]);
const claims = (from, one) =>
  CLAIMS.has(`${from} ${one.state}`) || (from === one.state && POLLED.has(one.state) && one.leased);

// Where an operation stands when nobody knows yet whether its post went out.
const UNSURE = new Set(["unknown_external_state", "reconciling", "needs_human"]);
// The move the product makes when a send's answer arrives after its turn was lost: the post is there.
const fromUnsureToPublished = (from, one) =>
  one.kind === "operations" && one.state === "published" && UNSURE.has(from);

// What the rule says of a woken worker's write under a token that is not its own, or nothing for that late receipt.
function staleSaid({ operation, receipt }, from, one) {
  const said = `${one.kind} ${one.state ?? ""} of ${operation} under token ${one.token}`;
  if (!fromUnsureToPublished(from, one)) return [said];
  return receipt?.woken ? [] : [`${said}, with no receipt recorded after the wake`];
}

// A woken worker may claim the operation again and write under that claim. Every other move that raises the token is
// judged by the token before it, so a move of the held work does not make the new token its own. A write is stale when
// it stands under a token that another copy raised last, or under an older one, unless it publishes an unsure operation
// on a network's receipt recorded after the wake. `writes` are all the operation's writes in their order; `own` marks
// the paused copy's, `woken` those after it woke.
export function staleWrites(pause) {
  let token = 0;
  let mine = false;
  let state = null;
  return pause.writes.flatMap((one) => {
    const from = state;
    let holds = mine && one.token === token;
    if (one.kind === "operations") {
      if (one.token > token) {
        mine = one.own && (mine || claims(state, one));
        token = one.token;
        holds = mine;
      }
      state = one.state;
    }
    return one.own && one.woken && !holds ? staleSaid(pause, from, one) : [];
  });
}

const unwritten = (lines) => (lines === undefined ? "not recorded" : `${lines} lines say one was not`);

const lostProcesses = (result) => {
  const restarted = (broken) => result.restarts.filter(broken).map((one) => `${one.how} of ${one.copy}`);
  return [
    rule("a lease ended while its worker was paused", [
      ...when(result.pauses.length < PAUSES, `${result.pauses.length} pauses`),
      ...result.pauses.filter((one) => !one.leaseEnded).map((one) => `${one.lease}: the lease never ended`),
    ]),
    rule("each stop and kill began a new copy", [
      ...when(result.restarts.length < RESTARTS, `${result.restarts.length} stops and kills`),
      ...restarted((one) => !one.newStart),
    ]),
    rule(
      "the balancer saw each api go",
      restarted((one) => one.copy.startsWith("api") && !one.gaugeZero),
    ),
    rule("the woken worker changed no row", result.pauses.flatMap(staleWrites)),
    rule("no lease taken twice", [
      ...new Set([...result.leasedTwice, ...(result.leasedTwiceAtEnd ?? ["not recorded at the end"])]),
    ]),
    rule(
      "every answer of a provider was written",
      when(result.unwrittenAnswers !== 0, unwritten(result.unwrittenAnswers)),
    ),
    rule(
      "a stopped worker leaves both apis in",
      when(result.apisDownWithWorker !== 0, `${result.apisDownWithWorker} samples with an api out`),
    ),
    rule(
      "nothing left claimed or dispatching",
      Object.entries(result.leftOpen)
        .filter(([, count]) => count > 0)
        .map(([state, count]) => `${count} ${state}`),
    ),
    rule(
      "a clean stop leaves nothing unsettled",
      when(result.cleanStopUnsettled > 0, `${result.cleanStopUnsettled} operations`),
    ),
  ];
};

const streams = ({ streams: { openBefore, closed, backSeconds } }) => [
  rule("a thousand streams were open", when(openBefore < STREAMS, `${openBefore} were open`)),
  rule("the restart closed every stream", when(closed < STREAMS, `${closed} closed`)),
  rule("every stream is back", when(!Number.isFinite(backSeconds), "they never all came back")),
  slowRow(
    "every stream is back within 120 s",
    when(backSeconds > STREAMS_BACK_SECONDS, `back after ${backSeconds} s`),
  ),
];

const networkFaults = ({ faults, kill }) => [
  rule("each network fault met a commit in flight", [
    ...when(faults.length < NETWORK_FAULTS, `${faults.length} faults`),
    ...faults.filter((one) => !one.arrived).map((one) => `${one.fault}: no commit arrived`),
  ]),
  rule(
    "an attempt ended with effect possible",
    when(!faults.some((one) => one.effects.includes("possible")), "no attempt ended possible"),
  ),
  rule(
    "the database was killed with every sender's commit held",
    when(!(kill.held >= kill.senders), `${kill.held} of ${kill.senders} held`),
  ),
  rule(
    "the database was not shut down cleanly",
    when(!kill.logged, "its log does not say it was not properly shut down"),
  ),
  rule("every answered create is still there", [
    ...when(
      !(kill.answered > 0 && kill.answered >= kill.asked),
      `${kill.answered} of ${kill.asked} creates were answered`,
    ),
    ...kill.missing.map((post) => `${post} is gone`),
  ]),
];

const lockedOut = ({ hold, connectionsRefused }) => [
  rule("reads were asked under the lock", when(hold.reads < LOCKED_READS, `${hold.reads} reads`)),
  rule(
    "nothing was published while admission was locked out",
    when(hold.published !== 0, `${hold.published} published`),
  ),
  rule("a request was refused 503 under the lock", when(!(hold.refused > 0), "none was")),
  rule("the connection limit was reached", when(!connectionsRefused, "no 53300 in a log")),
];

// The app goes on while its storage is away, so its own log is what shows that the storage was.
const refusedForRestore = (refusals, answers = {}) => [
  ...when(Object.keys(answers).length === 0, "none was asked"),
  ...when(refusals !== 0, `${refusals} were`),
];

const storageLost = ({ restoreRefusals, restoreAnswers, storageUnread, events }) => [
  rule("no request was refused for the restore guard", refusedForRestore(restoreRefusals, restoreAnswers)),
  rule(
    "the API logged that the ledger storage could not be read",
    when(!(storageUnread > 0), "no line of it"),
  ),
  rule("some claims were given back", when(!(events.givenBack > 0), "none was")),
  rule(
    "no claim was held past its lease of 300 s",
    when(!(events.oldestClaimSeconds <= CLAIM_LEASE_SECONDS), `${events.oldestClaimSeconds} s at most`),
  ),
  rule("sixty events were made", when(events.made < EVENTS, `${events.made} events`)),
  rule("no event ended dead without a try", events.deadUntried),
  rule(
    "no event lost a try unhandled",
    events.lostTries?.map((one) => `${one.id}: ${one.claims} tries, ${one.handled} handled`) ?? [
      "not recorded",
    ],
  ),
  rule("no effect happened twice", events.twice),
  rule(
    "every planted event ended done or dead",
    when(events.open !== 0, events.open === undefined ? "not recorded" : `${events.open} are neither`),
  ),
];

const mailDown = ({ failedSends, mails, lastTry }) => [
  rule("a send failed", when(!(failedSends > 0), "no send failed")),
  rule("each mail reached the receiver once", [
    ...when(mails.length === 0, "no mail was sent"),
    ...mails.filter((one) => one.received !== 1).map((one) => `${one.to} received ${one.received}`),
  ]),
  rule(
    "no other mail ended failed",
    mails.filter((one) => one.state === "failed").map((one) => `${one.to} ended failed`),
  ),
  rule(
    "the mail on its last try ended failed",
    when(lastTry.state !== "failed", `it ended ${lastTry.state}`),
  ),
];

// The last life of each copy, by its start where the figures hold one. An earlier life may have answered nothing.
const lastLives = (copies) =>
  new Set(
    Object.values(Object.groupBy(copies, (one) => one.name)).map((lives) =>
      lives.toSorted((a, b) => (a.started ?? 0) - (b.started ?? 0)).at(-1),
    ),
  );

// A killed copy never writes its last half minute, so its figure may be short by at most what it did then.
function figures({ targets, copies }) {
  const living = copies.filter((one) => !one.killed);
  const last = lastLives(copies);
  const killed = copies.filter((one) => one.killed);
  return [
    rule("a killed copy is listed", when(killed.length === 0, "no killed copy")),
    rule(
      "settled targets are exact",
      when(!(targets.counted > 0) || targets.shown !== targets.counted, JSON.stringify(targets)),
    ),
    rule("a living copy's requests are exact", [
      ...when(living.length === 0, "no living copy"),
      ...living
        .filter((one) => one.shown !== one.counted || (last.has(one) && !(one.counted > 0)))
        .map((one) => JSON.stringify(one)),
    ]),
    rule(
      "a killed copy misses its last half minute at most",
      killed
        .filter((one) => one.shown > one.counted || one.counted - one.shown > one.lastHalfMinute)
        .map((one) => JSON.stringify(one)),
    ),
  ];
}

// A figure the run writes down for someone to set a limit by; it breaks no guarantee.
const figure = (name, value, unit) => ({
  name,
  value,
  limit: null,
  unit,
  pass: typeof value === "number",
  finding: true,
});

const unmeasured = (one) =>
  !(one.answered > 0) || !(one.probeCalls > 0) || typeof one.busy !== "number"
    ? [`${one.target}: ${JSON.stringify(one)}`]
    : [];

const heldByItsOwn = ({ target, statuses, byAddress }) =>
  target === "authorize" && (statuses?.[429] ?? 0) > byAddress;

const floods = (result) => [
  rule("each flood was measured", [
    ...when(result.floods.length < FLOODS, `${result.floods.length} floods`),
    ...result.floods.flatMap(unmeasured),
  ]),
  rule(
    "an unknown cookie or key met the address limit",
    when(!result.floods.some((one) => one.byAddress > 0), "no 429 named the address limit"),
  ),
  rule(
    "the authorize flood was held by its own limit",
    when(!result.floods.some(heldByItsOwn), "no 429 of the authorize flood came from a limit of its own"),
  ),
  rule("the probe was never refused", [
    ...when(!(result.probe.answered > 0), "the probe had no answer"),
    ...result.probe.refused.map((one) => `${one.what}: ${one.status} during ${one.during}`),
  ]),
  ...result.floods.flatMap((one) => [
    figure(`${one.target}: requests answered`, one.answered, "requests"),
    figure(`${one.target}: probe p95`, one.probeP95Ms, "ms"),
    figure(`${one.target}: busy database connections`, one.busy, "connections"),
  ]),
];

// The windows of one scenario from the fault's start to its end.
const during = (result, name) =>
  scenarioWindows(result, name, result.load.scenarios[name]).filter(
    (window) => window.start >= result.fault.began && window.start < result.fault.ended,
  );

const spiked = (result) => {
  const { planned, sent, dropped, gaveUp, retries } = result.spike;
  return [
    rule(
      "the planned requests were sent or counted as dropped",
      when(!(planned > 0) || sent + dropped < planned * PLANNED_SHARE, JSON.stringify(result.spike)),
    ),
    rule(
      "the spike drove p95 over its limit",
      when(
        !during(result, "spike").some((one) => one.p95 === null || one.p95 >= LIMITS.p95Ms),
        "no window of the spike was over it",
      ),
    ),
    figure("dropped iterations", dropped, "iterations"),
    figure("requests a client gave up on", gaveUp, "requests"),
    figure("second tries", retries, "requests"),
  ];
};

const slowClients = ({ sockets, memoryMiB }) => {
  // The samples stay in the evidence; a miss says the three counts.
  const counts = JSON.stringify({ ...sockets, samples: undefined });
  // A socket counted at the start may have closed since, so what stood open beside the slow clients is the fewer.
  const base = Math.min(sockets.start, sockets.after ?? sockets.start);
  return [
    rule("a thousand sockets were seen open", when(!(sockets.seen - base >= SLOW_CLIENTS), counts)),
    rule(
      "the server closed the slow clients by 360 s",
      when(sockets.after === null || sockets.after > sockets.start + SOCKETS_LEFT_OVER, counts),
    ),
    rule("api and worker stayed within 1024 MiB", [
      ...when(memoryMiB.length === 0, "no memory sample"),
      ...memoryMiB.filter((one) => one > MEMORY_LIMIT_MIB).map((one) => `${one} MiB`),
    ]),
  ];
};

const limited = ({ refusals, mcpAnswered }) => [
  rule("every refusal is 429 with Retry-After", [
    ...when(refusals.length === 0, "nothing was refused"),
    ...refusals
      .filter((one) => one.status !== 429 || !(Number(one.retryAfter) > 0))
      .map((one) => `${one.status}, Retry-After ${one.retryAfter}`),
  ]),
  rule(
    "each of the three limits refused a call",
    PRINCIPAL_LIMITS.filter((name) => !refusals.some((one) => one.limits.includes(name))).map(
      (name) => `no refusal named ${name}`,
    ),
  ),
  rule("MCP tool calls were answered", when(!(mcpAnswered > 0), "none was")),
];

function signingUp(result) {
  const { load, users, signups, warmUp = 0 } = result;
  const failing = load.scenarios.users.stages.flatMap((stage, at) =>
    when(at >= warmUp && stage.failureRate > 0, `${stage.failureRate} of the reads of stage ${at} failed`),
  );
  const slowest = Math.max(...load.scenarios.users.stages.slice(warmUp).map((stage) => stage.p95));
  return [
    unansweredRow(result),
    rule("no request was refused", [
      ...failing,
      ...signups.refused.map((one) => `${one.step}: ${one.status}`),
    ]),
    rule("two hundred users were reached", when(!(users.reached >= VIRTUAL_USERS), `${users.reached} users`)),
    rule(
      "every sign-up reached its first workspace",
      when(
        !(signups.planned > 0) || signups.started < signups.planned || signups.finished < signups.started,
        `${signups.finished} of ${signups.started} started, ${signups.planned} planned`,
      ),
    ),
    figure("slowest stage's p95 of the users' reads", slowest, "ms"),
  ];
}

const underLoad = (result) => [
  unansweredRow(result),
  ...Object.entries(result.load.scenarios).flatMap(([name, one]) => [
    ...backRow(result, name, one),
    ...recoveredTail(result, name, one),
  ]),
];
const published = (result) => [
  ...markerRows(result),
  ...leakRows(result),
  drainedRow(result),
  waitingRow(result),
];

const withinRows = (result) =>
  Object.entries(result.load.scenarios).flatMap(([name, one]) => {
    const windows = scenarioWindows(result, name, one);
    const said = (window) =>
      `at ${window.start} s: ${window.figure} ${window.p95}, errors ${window.errorRate}`;
    const failing = windows.filter(
      (window) => !Number.isFinite(window.p95) || !(window.errorRate < LIMITS.errorRate),
    );
    const answered = row(`${name} answered within the error limit`, [
      ...when(windows.length === 0, "no window"),
      ...failing.map(said),
    ]);
    const within = slowRow(
      `${name} within the limits`,
      windows.filter((window) => window.p95 >= LIMITS.p95Ms).map(said),
      { judgedBy: figuresOf(windows) },
    );
    return [answered, within, ...tailRows(name, one, windows, 0)];
  });

const lineSaid = (line) => `${line.channel}: ${line.posts} posts, the last after ${line.lastSeconds} s`;

// Another person's reads beside a heavy case.
const anotherPerson = (probe) => [
  rule("another person was answered", [
    ...when(!(probe.answered > 0), "the probe got no answer"),
    ...when(probe.failed > 0, `${probe.failed} of its reads failed`),
    ...when(probe.answered > 0 && !Number.isFinite(probe.p95Ms), "its p95 was not measured"),
  ]),
  slowRow(
    "another person stayed within the limits",
    when(probe.p95Ms >= LIMITS.p95Ms, `its p95 was ${probe.p95Ms} ms`),
  ),
];

// A thousand posts a statement, then a burst already due: all of it goes out once while admission reads past the backlog.
const burstRows = ({ sizes, planted, burst, admission, stepFailures, queue }) => [
  rule(
    "no step of the ledger tick failed",
    stepFailures
      ? Object.entries(stepFailures).map(([step, count]) => `${step}: ${count} failed`)
      : ["not recorded"],
  ),
  rule(
    "each channel's line went out",
    burst.lines
      ?.filter((line) => !(Number.isFinite(line.lastSeconds) && Number.isFinite(line.limitSeconds)))
      .map(lineSaid) ?? ["not recorded"],
  ),
  slowRow(
    "each channel's line went out within 60 s of its rate",
    (burst.lines ?? []).filter((line) => line.lastSeconds > line.limitSeconds + LINE_SECONDS).map(lineSaid),
  ),
  rule("the backlog was planted, none of it due", [
    ...when(!(planted.future >= sizes.future), `${planted.future} of ${sizes.future}`),
    ...when(planted.futureDue !== 0, `${planted.futureDue} of them were due`),
  ]),
  rule("the burst was planted", when(!(planted.burst >= sizes.burst), `${planted.burst} of ${sizes.burst}`)),
  rule("every post of the burst was published", [
    ...when(burst.published < sizes.burst, `${burst.published} published of ${sizes.burst}`),
    ...when(burst.missed > 0, `${burst.missed} missed`),
    ...when(burst.failed > 0, `${burst.failed} failed`),
    ...when(burst.received < burst.published, `${burst.received} received`),
  ]),
  rule(
    "no post of the burst went out twice",
    burst.twice.map((marker) => `${marker} was received twice`),
  ),
  drainedRow({ queue }),
  waitingRow({ queue }),
  rule("the plan of an admission was read", when(!admission.plan, "no plan")),
  figure("publish delay of the burst, p95", burst.lateP95Seconds, "s"),
  figure("admission of a tick", admission.ms, "ms"),
];

// Fewer than the API's pool of 10, which another person's reads share.
const SEARCHES_AT_ONCE = 8;

const times = (answers) =>
  Object.entries(Object.groupBy(answers, (one) => `${one.what} ${one.status}`)).map(
    ([answer, list]) => `${answer}: ${list.length} times`,
  );

const reads = ({ sizes, logRows, pages, probe, searches, refused }) => [
  rule("the request log held its rows", when(!(logRows >= sizes.log), `${logRows} of ${sizes.log}`)),
  rule("every filtered page was read", [
    ...when(pages.length < 2, `${pages.length} filters read`),
    ...pages
      .filter((page) => page.status !== 200 || !(page.rows > 0))
      .map((page) => `${page.filter}: ${page.status}, ${page.rows} rows`),
    ...times(refused.filter((one) => one.what === "log page" && one.status !== 429)),
  ]),
  rule(
    "the harness stayed within each person's limit",
    times(refused.filter((one) => one.status === 429)).map((one) => `the harness's miss, ${one}`),
  ),
  rule(
    "at least eight searches ran at once",
    when(!(searches.active >= SEARCHES_AT_ONCE), `${searches.active} active`),
  ),
  rule(
    "every search was answered",
    when(!(searches.answered >= searches.asked), `${searches.answered} of ${searches.asked}`),
  ),
  ...anotherPerson(probe),
  ...pages.map((page) => figure(`log page of ${page.filter}`, page.ms, "ms")),
  figure("searches at once, p95", searches.p95Ms, "ms"),
];

// The five tables that grow with every request or publish, each planted with expired rows and a few that are not.
const expiredRows = ({ sizes, expired }) => {
  const found = EXPIRED_TABLES.map((name) => ({ name, ...expired.tables[name] }));
  return [
    rule(
      "each purged table was planted with its expired rows",
      found
        .filter((table) => !(table.due >= sizes.expired && table.planted > table.due))
        .map((table) => `${table.name}: ${table.due ?? "no"} expired rows of ${table.planted ?? "none"}`),
    ),
    rule(
      "each purged table lost its expired rows and no other",
      found
        .filter((table) => !(table.left === table.planted - table.due))
        .map((table) => `${table.name}: ${table.left} left of ${table.planted}, ${table.due} were expired`),
    ),
    ...found.map((table) => figure(`purge of expired ${table.name}`, table.seconds ?? null, "s")),
  ];
};

const purged = ({ sizes, purge }) => {
  const tables = Object.entries(purge.tables);
  return [
    rule("the rows were planted", [
      ...when(!(purge.tables.posts?.before >= sizes.posts), `${purge.tables.posts?.before ?? 0} posts`),
    ]),
    rule("no statement was cancelled", purge.cancelled),
    rule("the rows fell", [
      ...when(tables.length === 0, "no table was counted"),
      ...tables
        .filter(([, one]) => !(one.after < one.before))
        .map(([name, one]) => `${name}: ${one.before} before, ${one.after} after`),
    ]),
    rule("the removed workspace is gone", when(!purge.workspaceGone, "it is still there")),
  ];
};

const DISKS = ["database", "media"];

// The disks of the case for which no record holds.
const disksWithout = (disks, holds) =>
  DISKS.filter((name) => !disks.some((one) => one.disk === name && holds(one)));

// The writes refused while a disk was full: its own, and those the running load met in the same window.
const refusedOn = (disk) => disk.writes.filter((status) => status === 503).length + (disk.loadRefused ?? 0);

// Both volumes filled to the last byte and freed again, while a refused write stayed a 503.
const disksFull = (result) => {
  const { disks, stored = [], answered500, databaseBack, checkpoints, oldestSeconds } = result;
  const writes = disks.flatMap((one) => one.writes);
  return [
    // A full disk loses the records it cannot write, so its trace may be in the database's output alone.
    rule(
      "a full disk left a trace in the database's log",
      when(
        !(result.databaseErrors?.records > 0 || result.databaseErrors?.output > 0),
        "no error record and no line of the output",
      ),
    ),
    rule(
      "each disk was filled and freed",
      disksWithout(disks, (one) => one.filled && one.freed).map((name) => `the ${name} disk was not`),
    ),
    rule(
      "each disk refused a write as unavailable",
      disksWithout(disks, (one) => refusedOn(one) > 0).map((name) => `the ${name} disk did not`),
    ),
    rule(
      "each disk's own service said no space was left",
      disksWithout(disks, (one) => one.noSpace > 0).map((name) => `the ${name} disk's did not`),
    ),
    rule("no request was answered 500", [
      ...when(writes.length === 0, "no write was tried on a full disk"),
      ...writes.filter((status) => status === 500).map(() => "a write on a full disk answered 500"),
      ...answered500,
    ]),
    rule(
      "no write was refused as the harness's own",
      writes.filter((status) => status >= 400 && status < 500).map((status) => `a write answered ${status}`),
    ),
    rule("the database is running again", when(!databaseBack, "it is not")),
    rule("every stored file reads back as it was sent", [
      ...when(stored.length === 0, "no stored file was read back"),
      ...stored.filter((one) => one.read !== "as sent").map((one) => one.read ?? "a file was not read"),
    ]),
    ...disks.map((one) =>
      figure(`writes refused while the ${one.disk} disk was full`, refusedOn(one), "writes"),
    ),
    figure("checkpoints asked for", checkpoints?.asked, "checkpoints"),
    figure("checkpoints on time", checkpoints?.timed, "checkpoints"),
    figure("oldest open transaction", oldestSeconds, "s"),
  ];
};

const VIDEO_PASSES = 2;
const VIDEO_WORKERS = 2;

// A worker sends one video at a time, so two workers have two at the provider and never more.
const oneEach = ({ held, workers, mostByOne }) =>
  rule(
    "each worker had one upload at the provider at the same moment",
    when(
      !(held === VIDEO_WORKERS && workers === VIDEO_WORKERS && mostByOne === 1),
      `${held} at most, from ${workers} workers, ${mostByOne} at most from one`,
    ),
  );

const heldBack = (throttled) =>
  rule("each worker was throttled on a quarter of a processor", [
    ...when(throttled.length < VIDEO_WORKERS, `${throttled.length} workers read`),
    ...throttled
      .filter((one) => !(one.after > one.before))
      .map((one) => `${one.copy}: ${one.before} periods before, ${one.after} after`),
  ]);

// The case arms no fault, so any attempt that ended with a class of error is one to look at.
function refusedIn(passes) {
  if (passes.length === 0 || passes.some((one) => !(one.attempts?.length > 0))) return ["not recorded"];
  const classes = passes.flatMap((one) => one.attempts.map((attempt) => attempt.error_class)).filter(Boolean);
  return [...new Set(classes)]
    .sort()
    .map((name) => `${name}: ${classes.filter((one) => one === name).length}`);
}

const videos = ({ passes, atProvider, copies, throttled, leasesLost, probe, memoryPeakMiB }) => [
  rule("every video post was published", [
    ...when(passes.length < VIDEO_PASSES, `${passes.length} passes`),
    ...passes
      .filter((one) => !(one.published >= one.asked))
      .map((one) => `${one.pass}: ${one.published} of ${one.asked}`),
  ]),
  rule("no post was refused by the network", refusedIn(passes)),
  oneEach(atProvider),
  rule("no copy was killed for memory", [
    ...when(copies.length === 0, "no copy was read"),
    ...copies
      .filter((one) => one.killed || one.restarted > 0)
      .map((one) => `${one.copy}: ${one.killed ? "killed" : `restarted ${one.restarted} times`}`),
  ]),
  heldBack(throttled),
  rule(
    "no lease was lost on a quarter of a processor",
    when(leasesLost !== 0, `${leasesLost ?? "not counted"} lost`),
  ),
  ...anotherPerson(probe),
  ...passes.map((one) => figure(`publishing the videos, ${one.pass}`, one.seconds, "s")),
  figure("most memory a copy held", memoryPeakMiB, "MiB"),
];

// Each of these runs inside a steady load, so the load's own rules apply to it too.
const faults = Object.fromEntries(
  Object.entries(FAULT_RULES).map(([name, own]) => [
    name,
    (result) => [...underLoad(result), ...own(result)],
  ]),
);

const CASES = {
  ...faults,
  9: (result) => [...underLoad(result), ...published(result), ...disksFull(result)],
  12: (result) => [unansweredRow(result), ...videos(result)],
  11: (result) => [...underLoad(result), ...burstRows(result)],
  16: (result) => [unansweredRow(result), ...reads(result)],
  17: (result) => [unansweredRow(result), ...expiredRows(result), ...purged(result)],
  two: (result) => [
    unansweredRow(result),
    ...withinRows(result),
    rule("each api answered", each(result.apiAnswers, API_COPIES, "answered nothing")),
    drainedRow(result),
    waitingRow(result),
  ],
  1: (result) => [...underLoad(result), ...published(result), ...contention(result)],
  2: (result) => [...underLoad(result), ...published(result), ...lostProcesses(result)],
  3: (result) => [...underLoad(result), ...published(result), ...networkFaults(result)],
  4: (result) => [...underLoad(result), ...published(result), ...lockedOut(result)],
  5: (result) => [...underLoad(result), ...storageLost(result)],
  6: (result) => [...underLoad(result), ...floods(result)],
  7: (result) => [...underLoad(result), ...spiked(result)],
  8: (result) => [...underLoad(result), ...slowClients(result)],
  13: (result) => [...underLoad(result), ...mailDown(result)],
  10: (result) => [...underLoad(result), ...streams(result)],
  14: (result) => [...underLoad(result), ...limited(result)],
  15: signingUp,
  18: figures,
};

// A call of the harness that met a limit made nothing, and the cases' own rows would not see that it is missing.
const limitRows = ({ requests = [] }) => {
  const met = requests.filter((one) => one.status === 429);
  if (met.length === 0) return [];
  const said = times(met).map((one) => `the harness's miss, ${one}`);
  return [rule("no call of the harness met a limit", said)];
};

// The figures' case watches nothing, so it keeps no log of the database.
const logRows = ({ case: number, databaseErrors }) => {
  if (number === 18) return [];
  const why = databaseErrors?.readToEnd === false ? "the harness's own line was not found" : "not recorded";
  return [rule("the database's log was read to its end", when(databaseErrors?.readToEnd !== true, why))];
};

/** The rows of a case, from what it observed; `result.case` names it. A case with a fault under load starts steady or is not run. */
export function judge(result) {
  // Only a case run twice says so in words; the figures' case lists the copies it read under the same name.
  const run = typeof result.copies === "string" ? ` with ${result.copies}` : "";
  const label = `case ${result.case}${run}`;
  const reason = result.fault && result.load ? unsteady(result) : null;
  if (reason) return [{ name: label, value: null, notRun: reason }];
  const found = [...CASES[result.case](result), ...logRows(result), ...limitRows(result)];
  return found.map((one) => ({ ...one, name: `${label}: ${one.name}` }));
}
