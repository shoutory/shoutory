// A k6 breakpoint run, started by `perf/measure/k6.mjs` in the `grafana/k6` container (never installed). The load rises
// by stages at a stated rate of new sessions a second regardless of how fast the app answers; each scenario and stage has
// its own latency and error metric and its own abort rule (a slow or failing stage, or any dropped iteration), so the
// breakpoint is the last stage that held. One scenario runs alone; several in one run are a mix.
//
// Inputs (environment): SCENARIO (a scenario name, or `mixed`), BASE_URL, ORIGIN, PLAN (a JSON object: for each scenario
// its `stages` of {duration, target}, its `maxVus` and, in a mix, the `totals` of each stage), P95_MS, ERROR_RATE, and the
// file /work/targets.json with the sessions' cookies and the workspaces and channels the load spreads over.

import { sleep } from "k6";
import { sha256 } from "k6/crypto";
import { SharedArray } from "k6/data";
import exec from "k6/execution";
import http from "k6/http";
import { Counter, Rate, Trend } from "k6/metrics";
import { dataFrom } from "./answer.js";
import { signInRequest } from "./sign-in.js";
import { endsOf, stageAt, withDrops } from "./stages.js";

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
      latency: ENDS.map((_, at) => new Trend(`${name}_latency_stage_${at}`, true)),
      failure: ENDS.map((_, at) => new Rate(`${name}_failure_stage_${at}`)),
      // The answers that were the limiter's 429, so a stage they broke is not taken for the app's.
      limited: ENDS.map((_, at) => new Counter(`${name}_limited_stage_${at}`)),
    },
  ]),
);

export const options = {
  scenarios: Object.fromEntries(
    NAMES.map((name) => [
      name,
      {
        executor: "ramping-arrival-rate",
        startRate: 1,
        timeUnit: "1s",
        preAllocatedVUs: Math.min(50, PLAN[name].maxVus),
        maxVUs: PLAN[name].maxVus,
        stages: PLAN[name].stages,
        exec: name,
      },
    ]),
  ),
  // A run at a fixed rate (the recovery and the fault) has no abort rules: it measures what happens, not where it breaks.
  thresholds: Object.fromEntries(
    (__ENV.ABORT === "false" ? [] : NAMES).flatMap((name) => [
      ...ENDS.flatMap((_, at) => [
        [
          `${name}_latency_stage_${at}`,
          [{ threshold: `p(95)<${P95_MS}`, abortOnFail: true, delayAbortEval: "5s" }],
        ],
        [
          `${name}_failure_stage_${at}`,
          [{ threshold: `rate<${ERROR_RATE}`, abortOnFail: true, delayAbortEval: "5s" }],
        ],
      ]),
      [`dropped_iterations{scenario:${name}}`, [{ threshold: "count==0", abortOnFail: true }]],
    ]),
  ),
};

const stageNow = () => {
  return stageAt(ENDS, (Date.now() - exec.scenario.startTime) / 1000);
};
const pick = (list) => list[exec.scenario.iterationInTest % list.length];

// `signedIn` false sends no cookie: the request is a person's first, before any session.
function send(method, path, body, extra = {}, signedIn = true) {
  const payload = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
  const answer = http.request(method, `${BASE}${path}`, payload, {
    headers: {
      "content-type": "application/json",
      origin: __ENV.ORIGIN,
      "x-shoutory-client": "web",
      ...(signedIn ? { cookie: pick(WORLD.cookies) } : {}),
      ...extra,
    },
    tags: { name: `${method} ${path.replace(/[0-9a-f-]{36}/g, "{id}").split("?")[0]}` },
  });
  const at = stageNow();
  const mine = METRICS[exec.scenario.name];
  mine.latency[at].add(answer.timings.duration);
  mine.failure[at].add(answer.status === 0 || answer.status >= 400);
  if (answer.status === 429) mine.limited[at].add(1);
  return answer;
}

// A person signing in: one password check, the costliest request a user makes, with no session and no pause.
export function signingIn() {
  const { body, forwardedFor } = signInRequest(exec.scenario.iterationInTest, WORLD.signIn);
  send("POST", "/api/auth/sign-in/email", body, { "x-forwarded-for": forwardedFor }, false);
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
  if (data === null && answer.status > 0 && answer.status < 400)
    METRICS[exec.scenario.name].failure[stageNow()].add(true);
  return data;
}

const created = (target, text) =>
  dataOf(send("POST", `/api/v1/workspaces/${target.workspace}/posts`, draftOf(target.channel, text)));

// A session: a client opens the lists and the calendar, with the pauses of a person between them.
export function browsing() {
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

// The same session as a browsing one, in a small workspace that shares the instance with the one under load.
export function neighbour() {
  browse(pick(WORLD.neighbourTargets));
}

// A post held for a day a month away: the stock the admission pass has to scan past, never due during the run.
export function scheduling() {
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
  const target = pick(WORLD.targets);
  const bytes = png();
  const base = `/api/v1/workspaces/${target.workspace}/media`;
  const registered = {
    file_name: "load.png",
    mime: "image/png",
    byte_size: bytes.byteLength,
    sha256: sha256(bytes, "hex"),
  };
  const made = dataOf(send("POST", base, registered));
  if (made === null) return;
  send("PUT", made.url, bytes, { "content-type": "application/octet-stream" });
  send("POST", `${base}/${made.id}/complete`);
}

// A stage's p95, failure rate and request count, in stage order. The test aborts on the first dropped iteration, so the
// drops are those of the stage the run had reached when it ended.
function stagesOf(data, name) {
  const plan = PLAN[name];
  const stages = plan.stages.map((stage, at) => {
    const failures = data.metrics[`${name}_failure_stage_${at}`].values;
    const requests = failures.passes + failures.fails;
    return {
      target: stage.target,
      total: plan.totals ? plan.totals[at] : stage.target,
      duration: stage.duration,
      requests,
      p95: requests === 0 ? null : data.metrics[`${name}_latency_stage_${at}`].values["p(95)"],
      failureRate: requests === 0 ? null : failures.rate,
      limited: data.metrics[`${name}_limited_stage_${at}`]?.values.count ?? 0,
      dropped: 0,
    };
  });
  const dropped = data.metrics[`dropped_iterations{scenario:${name}}`]?.values.count ?? 0;
  return { stages: withDrops(stages, ENDS, dropped, data.state.testRunDurationMs / 1000), dropped };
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
    raw: data,
  };
  return { [`/out/${NAME}.json`]: JSON.stringify(result) };
}
