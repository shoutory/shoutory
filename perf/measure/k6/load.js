// A k6 breakpoint run, started by `perf/measure/k6.mjs` in the `grafana/k6` container (never installed). The load rises
// by stages at a stated rate of new sessions a second regardless of how fast the app answers; each scenario and stage has
// its own latency and error metric and its own abort rule (a slow or failing stage), so the breakpoint is the last stage
// that held. One scenario runs alone; several in one run are a mix.
//
// Inputs (environment): SCENARIO (a scenario name, or `mixed`), BASE_URL, ORIGIN, PLAN (a JSON object: for each scenario
// its `stages` of {duration, target}, its `maxVus` and, in a mix, the `totals` of each stage), P95_MS, ERROR_RATE,
// PATIENCE (how long a client of the spike waits), and the file /work/targets.json with the people's sessions and
// addresses and the workspaces and channels the load spreads over. A scenario whose plan says `users` takes its stage
// targets as a number of users, each waiting for one round before the next, not as arrivals a second.

import { sleep } from "k6";
import { sha256 } from "k6/crypto";
import { SharedArray } from "k6/data";
import exec from "k6/execution";
import http from "k6/http";
import { Counter, Rate, Trend } from "k6/metrics";
import { ANSWER_LIMIT_MS, dataFrom, FAILED_LINES, failedLine, gaveUp, latencyOf, routeOf } from "./answer.js";
import { personOf, signInRequest } from "./sign-in.js";
import { endsOf, stageAt, stageFigures, thresholdsFor, withShortfall } from "./stages.js";

const NAME = __ENV.SCENARIO;
const BASE = __ENV.BASE_URL;
const PLAN = JSON.parse(__ENV.PLAN);
const NAMES = Object.keys(PLAN);
const P95_MS = Number(__ENV.P95_MS ?? 300);
const ERROR_RATE = Number(__ENV.ERROR_RATE ?? 0.01);
const IMAGE_SIDE = 64;

const WORLD = new SharedArray("world", () => [JSON.parse(open("/work/targets.json"))])[0];

// Every scenario of a run has the same stage durations.
const ENDS = endsOf(PLAN[NAMES[0]].stages);
const METRICS = Object.fromEntries(
  NAMES.map((name) => [
    name,
    {
      // Every iteration started, so a stage that made less than its plan is seen.
      iterations: ENDS.map((_, at) => new Counter(`${name}_iterations_stage_${at}`)),
      latency: ENDS.map((_, at) => new Trend(`${name}_latency_stage_${at}`, true)),
      failure: ENDS.map((_, at) => new Rate(`${name}_failure_stage_${at}`)),
      // The answers that were the limiter's 429, so a stage they broke is not taken for the app's.
      limited: ENDS.map((_, at) => new Counter(`${name}_limited_stage_${at}`)),
      // A connection that gave no answer, and an answer that came too late: neither is ever an ordinary failure.
      unanswered: ENDS.map((_, at) => new Counter(`${name}_unanswered_stage_${at}`)),
      late: ENDS.map((_, at) => new Counter(`${name}_late_stage_${at}`)),
      // A client that waited its patience out and left, and the tries it made after the first.
      gaveUp: ENDS.map((_, at) => new Counter(`${name}_gave_up_stage_${at}`)),
      retries: ENDS.map((_, at) => new Counter(`${name}_retries_stage_${at}`)),
      // k6 cannot join the percentiles of stages, so the answers at or over the p95 limit are counted beside them.
      slow: ENDS.map((_, at) => new Counter(`${name}_slow_stage_${at}`)),
    },
  ]),
);

const executorOf = (name) =>
  PLAN[name].users
    ? { executor: "ramping-vus", startVUs: PLAN[name].stages[0].target, gracefulRampDown: "5s" }
    : {
        executor: "ramping-arrival-rate",
        startRate: 1,
        timeUnit: "1s",
        preAllocatedVUs: Math.min(PLAN[name].readyVus ?? 50, PLAN[name].maxVus),
        maxVUs: PLAN[name].maxVus,
      };

export const options = {
  scenarios: Object.fromEntries(
    NAMES.map((name) => [name, { ...executorOf(name), stages: PLAN[name].stages, exec: name }]),
  ),
  // A run at a fixed rate (the recovery and the fault) has no abort rules: it measures what happens, not where it breaks.
  thresholds: Object.fromEntries(
    (__ENV.ABORT === "false" ? [] : NAMES).flatMap((name) => [
      ...Object.entries(thresholdsFor(name, PLAN[name].stages, { p95Ms: P95_MS, errorRate: ERROR_RATE })),
      // A rule that cannot fail: k6 puts a scenario's own drop count in the summary only when a threshold names it.
      [`dropped_iterations{scenario:${name}}`, ["count>=0"]],
    ]),
  ),
};

const stageNow = () => {
  return stageAt(ENDS, (Date.now() - exec.scenario.startTime) / 1000);
};
const pick = (list) => list[exec.scenario.iterationInTest % list.length];

const began = () => METRICS[exec.scenario.name].iterations[stageNow()].add(1);

// Each virtual user is one seeded person, with that person's session and address, so no one person's limit is the load's.
function asPerson() {
  const { cookie, address } = personOf(WORLD.people, exec.vu.idInTest);
  return { cookie, "x-forwarded-for": address };
}

// Each virtual user counts its own lines; the runner keeps the first of them all.
let noted = 0;
const routes = new WeakMap();
function note(answer) {
  if (__ENV.LOG_FAILED !== "true" || noted >= FAILED_LINES) return;
  noted += 1;
  const { status, error, body } = answer;
  console.warn(
    failedLine({ time: new Date().toISOString(), route: routes.get(answer), status, error, body }),
  );
}

// `signedIn` false sends no cookie: the request is a person's first, before any session. With a `timeout` the caller is
// a client that leaves after it, and its leaving is counted apart from a connection that gave no answer.
function send(method, path, body, extra = {}, { signedIn = true, timeout } = {}) {
  const payload = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
  const answer = http.request(method, `${BASE}${path}`, payload, {
    headers: {
      "content-type": "application/json",
      origin: __ENV.ORIGIN,
      "x-shoutory-client": "web",
      ...(signedIn ? asPerson() : {}),
      ...extra,
    },
    tags: { name: routeOf(method, path) },
    ...(timeout ? { timeout } : {}),
  });
  // Kept beside the answer: k6's answer is its own object, which takes no new field.
  routes.set(answer, routeOf(method, path));
  if (answer.status === 0 || answer.status >= 400) note(answer);
  const at = stageNow();
  const mine = METRICS[exec.scenario.name];
  mine.latency[at].add(latencyOf(answer.timings));
  mine.failure[at].add(answer.status === 0 || answer.status >= 400);
  if (answer.status === 429) mine.limited[at].add(1);
  if (timeout && gaveUp(answer)) mine.gaveUp[at].add(1);
  else if (answer.status === 0) mine.unanswered[at].add(1);
  if (latencyOf(answer.timings) > ANSWER_LIMIT_MS) mine.late[at].add(1);
  if (latencyOf(answer.timings) >= P95_MS) mine.slow[at].add(1);
  return answer;
}

// A person signing in: one password check, the costliest request a user makes, with no session and no pause.
export function signingIn() {
  began();
  const { body, forwardedFor } = signInRequest(exec.scenario.iterationInTest, WORLD.signIn);
  send("POST", "/api/auth/sign-in/email", body, { "x-forwarded-for": forwardedFor }, { signedIn: false });
}

const key = () => ({ "idempotency-key": crypto.randomUUID() });
const draftOf = (channel, text, media) => ({
  draft: {
    variants: [
      {
        channel_id: channel,
        locale: null,
        post_type: media ? "image" : "text",
        text,
        parts: [],
        settings: {},
        media: media ? [{ media_id: media, alt_text: null, crop: null }] : [],
      },
    ],
  },
});
// The data of an answer, or null. An error answer was counted as failed by `send`; a good status with no usable data is
// counted here, so an iteration that cannot go on ends as one failed request and never reads a field of nothing.
function dataOf(answer) {
  const data = dataFrom(answer.status, answer.body);
  if (data === null && answer.status > 0 && answer.status < 400) {
    METRICS[exec.scenario.name].failure[stageNow()].add(true);
    note(answer);
  }
  return data;
}

const created = (target, text) =>
  dataOf(send("POST", `/api/v1/workspaces/${target.workspace}/posts`, draftOf(target.channel, text), key()));

// A session: a client opens the lists and the calendar, with the pauses of a person between them.
export function browsing() {
  began();
  browse(pick(WORLD.targets));
}

function browse(target) {
  const base = `/api/v1/workspaces/${target.workspace}`;
  const from = new Date();
  const to = new Date(from.getTime() + 30 * 86_400_000);
  send("GET", "/api/v1/workspaces?limit=50");
  sleep(1 + Math.random() * 2);
  send("GET", `${base}/posts?limit=50`);
  sleep(1 + Math.random() * 2);
  send("GET", `${base}/calendar?from=${from.toISOString()}&to=${to.toISOString()}`);
}

// A user who is there all the time: a browsing round, then a pause to read it.
export function users() {
  began();
  browse(pick(WORLD.targets));
  sleep(1 + Math.random() * 2);
}

const PATIENCE = __ENV.PATIENCE ?? "10s";
const SECOND_TRIES = 3;

// One read of a client that will not wait: it leaves after its patience and asks again, three times at most. The person
// is picked by the arrival, since a fast stack needs few virtual users and each person has a limit of their own.
export function spike() {
  began();
  const { workspace } = pick(WORLD.targets);
  const { cookie, address } = personOf(WORLD.people, exec.scenario.iterationInTest + 1);
  const who = { cookie, "x-forwarded-for": address };
  for (let attempt = 0; attempt <= SECOND_TRIES; attempt += 1) {
    if (attempt > 0) METRICS[exec.scenario.name].retries[stageNow()].add(1);
    const answer = send("GET", `/api/v1/workspaces/${workspace}/posts?limit=50`, undefined, who, {
      timeout: PATIENCE,
    });
    if (!gaveUp(answer)) return;
  }
}

// The same session as a browsing one, in a small workspace that shares the instance with the one under load.
export function neighbour() {
  began();
  browse(pick(WORLD.neighbourTargets));
}

// A post held for a day a month away: the stock the admission pass has to scan past, never due during the run.
export function scheduling() {
  began();
  const target = pick(WORLD.targets);
  const post = created(target, `held ${exec.scenario.iterationInTest}`);
  if (post === null) return;
  const localDue = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 16);
  send(
    "POST",
    `/api/v1/workspaces/${target.workspace}/posts/${post.id}/schedule`,
    { local_due: localDue },
    key(),
  );
}

// The write burst: the same two writes as a scheduling session, run at a fixed rate with no think time, to see what a commit
// costs when many commit at once. Its own scenario name keeps its result file apart from the scheduling breakpoint's.
export const writeBurst = scheduling;

// A post published at once: it goes to the provider simulator through the ledger and the queue.
export function publishing() {
  began();
  const target = pick(WORLD.targets);
  const post = created(target, `now ${exec.scenario.iterationInTest}`);
  if (post === null) return;
  send("POST", `/api/v1/workspaces/${target.workspace}/posts/${post.id}/publish`, {}, key());
}

// A valid PNG of random pixels, so no two files share a digest: stored (uncompressed) deflate blocks, so no compressor.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let step = 0; step < 8; step += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
const crc32 = (bytes) => {
  let value = 0xffffffff;
  for (const byte of bytes) value = CRC_TABLE[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
};
const be32 = (number) => [number >>> 24, (number >>> 16) & 255, (number >>> 8) & 255, number & 255];
const chunk = (type, data) => {
  const body = [...type].map((letter) => letter.charCodeAt(0)).concat(Array.from(data));
  return [...be32(data.length), ...body, ...be32(crc32(body))];
};
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function png() {
  const row = IMAGE_SIDE * 3 + 1;
  const raw = new Uint8Array(row * IMAGE_SIDE);
  crypto.getRandomValues(raw);
  for (let at = 0; at < IMAGE_SIDE; at += 1) raw[at * row] = 0;
  const length = raw.length;
  const stored = [
    0x78,
    0x01,
    1,
    length & 255,
    length >>> 8,
    ~length & 255,
    (~length >>> 8) & 255,
    ...raw,
    ...be32(adler32(raw)),
  ];
  const header = [...be32(IMAGE_SIDE), ...be32(IMAGE_SIDE), 8, 2, 0, 0, 0];
  const bytes = [
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", header),
    ...chunk("IDAT", stored),
    ...chunk("IEND", []),
  ];
  return new Uint8Array(bytes).buffer;
}

// An upload as the web client does it: register the file, put its bytes, say it is complete.
export function uploads() {
  began();
  const target = pick(WORLD.targets);
  const bytes = png();
  const base = `/api/v1/workspaces/${target.workspace}/media`;
  const registered = {
    file_name: "load.png",
    mime: "image/png",
    byte_size: bytes.byteLength,
    sha256: sha256(bytes, "hex"),
  };
  const made = dataOf(send("POST", base, registered, key()));
  if (made === null) return;
  send("PUT", made.url, bytes, { "content-type": "application/octet-stream" });
  send("POST", `${base}/${made.id}/complete`, undefined, key());
}

// A stage's figures in stage order, and the iterations k6 dropped over the whole scenario.
function stagesOf(data, name) {
  const stages = stageFigures(data.metrics, name, PLAN[name]);
  const dropped = data.metrics[`dropped_iterations{scenario:${name}}`]?.values.count ?? 0;
  return { stages: withShortfall(stages, data.state.testRunDurationMs / 1000, PLAN[name]), dropped };
}

// The summary the runner reads: for each scenario every stage's numbers beside its stage, and what the generator held.
export function handleSummary(data) {
  const scenarios = Object.fromEntries(NAMES.map((name) => [name, stagesOf(data, name)]));
  const result = {
    scenario: NAME,
    // The start of k6's run. It equals the scenarios' start, which the stage clock counts from, only while the script has no setup().
    startedAt: Date.now() - data.state.testRunDurationMs,
    ...(NAMES.length === 1 ? scenarios[NAMES[0]] : { scenarios }),
    dropped: data.metrics.dropped_iterations?.values.count ?? 0,
    vusMax: data.metrics.vus_max?.values.max ?? 0,
    vusCap: NAMES.reduce((sum, name) => sum + PLAN[name].maxVus, 0),
    // The most users at work at once, which `vusMax`, the number set aside, does not say.
    vusReached: data.metrics.vus?.values.max ?? 0,
    raw: data,
  };
  return { [`/out/${NAME}.json`]: JSON.stringify(result) };
}
