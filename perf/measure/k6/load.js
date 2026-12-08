// A k6 breakpoint scenario, started by `perf/measure/k6.mjs` in the `grafana/k6` container (never installed). The load rises
// by stages at a stated rate of new sessions a second regardless of how fast the app answers; each stage has its own
// latency and error metric and its own abort rule, so the breakpoint is the last stage that held.
//
// Inputs (environment): SCENARIO, BASE_URL, ORIGIN, STAGES (a JSON list of {duration, target}), P95_MS, ERROR_RATE,
// and the file /work/targets.json with the sessions' cookies and the workspaces and channels the load spreads over.

import { sleep } from "k6";
import { sha256 } from "k6/crypto";
import { SharedArray } from "k6/data";
import exec from "k6/execution";
import http from "k6/http";
import { Rate, Trend } from "k6/metrics";

const NAME = __ENV.SCENARIO;
const BASE = __ENV.BASE_URL;
const STAGES = JSON.parse(__ENV.STAGES);
const P95_MS = Number(__ENV.P95_MS ?? 300);
const ERROR_RATE = Number(__ENV.ERROR_RATE ?? 0.01);
const IMAGE_SIDE = 64;

const WORLD = new SharedArray("world", () => [JSON.parse(open("/work/targets.json"))])[0];

const seconds = (text) => {
  const [, number, unit] = /^(\d+)(s|m)$/.exec(text);
  return Number(number) * (unit === "m" ? 60 : 1);
};
let elapsedSeconds = 0;
const ENDS = STAGES.map((stage) => {
  elapsedSeconds += seconds(stage.duration);
  return elapsedSeconds;
});
const latency = STAGES.map((_, at) => new Trend(`latency_stage_${at}`, true));
const failure = STAGES.map((_, at) => new Rate(`failure_stage_${at}`));

export const options = {
  scenarios: {
    [NAME]: {
      executor: "ramping-arrival-rate",
      startRate: 1,
      timeUnit: "1s",
      preAllocatedVUs: Number(__ENV.VUS ?? 50),
      maxVUs: Number(__ENV.MAX_VUS ?? 400),
      stages: STAGES,
      exec: NAME,
    },
  },
  thresholds: Object.fromEntries(
    STAGES.flatMap((_, at) => [
      [`latency_stage_${at}`, [{ threshold: `p(95)<${P95_MS}`, abortOnFail: true, delayAbortEval: "5s" }]],
      [`failure_stage_${at}`, [{ threshold: `rate<${ERROR_RATE}`, abortOnFail: true, delayAbortEval: "5s" }]],
    ]),
  ),
};

const stageNow = () => {
  const elapsed = (Date.now() - exec.scenario.startTime) / 1000;
  const at = ENDS.findIndex((end) => elapsed < end);
  return at === -1 ? ENDS.length - 1 : at;
};
const pick = (list) => list[exec.scenario.iterationInTest % list.length];

function send(method, path, body, extra = {}) {
  const user = pick(WORLD.cookies);
  const payload = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
  const answer = http.request(method, `${BASE}${path}`, payload, {
    headers: {
      "content-type": "application/json",
      origin: __ENV.ORIGIN,
      "x-shoutory-client": "web",
      cookie: user,
      ...extra,
    },
    tags: { name: `${method} ${path.replace(/[0-9a-f-]{36}/g, "{id}").split("?")[0]}` },
  });
  const at = stageNow();
  latency[at].add(answer.timings.duration);
  failure[at].add(answer.status === 0 || answer.status >= 400);
  return answer;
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
const created = (target, text) =>
  send("POST", `/api/v1/workspaces/${target.workspace}/posts`, draftOf(target.channel, text));

// A session: a client opens the lists and the calendar, with the pauses of a person between them.
export function browsing() {
  const target = pick(WORLD.targets);
  const base = `/api/v1/workspaces/${target.workspace}`;
  const from = new Date();
  const to = new Date(from.getTime() + 30 * 86_400_000);
  send("GET", "/api/v1/workspaces?limit=50");
  sleep(1 + Math.random() * 2);
  send("GET", `${base}/posts?limit=50`);
  sleep(1 + Math.random() * 2);
  send("GET", `${base}/calendar?from=${from.toISOString()}&to=${to.toISOString()}`);
}

// A post held for a day a month away: the stock the admission pass has to scan past, never due during the run.
export function scheduling() {
  const target = pick(WORLD.targets);
  const post = created(target, `held ${exec.scenario.iterationInTest}`).json("data");
  const localDue = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 16);
  send(
    "POST",
    `/api/v1/workspaces/${target.workspace}/posts/${post.id}/schedule`,
    { local_due: localDue },
    key(),
  );
}

// A post published at once: it goes to the provider simulator through the ledger and the queue.
export function publishing() {
  const target = pick(WORLD.targets);
  const post = created(target, `now ${exec.scenario.iterationInTest}`).json("data");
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
  const made = send("POST", base, registered).json("data");
  send("PUT", made.url, bytes, { "content-type": "application/octet-stream" });
  send("POST", `${base}/${made.id}/complete`);
}

// The summary the runner reads: every stage's p95, failure rate and request count, in stage order, beside the stages.
export function handleSummary(data) {
  const stages = STAGES.map((stage, at) => {
    const failures = data.metrics[`failure_stage_${at}`].values;
    const requests = failures.passes + failures.fails;
    return {
      target: stage.target,
      duration: stage.duration,
      requests,
      p95: requests === 0 ? null : data.metrics[`latency_stage_${at}`].values["p(95)"],
      failureRate: requests === 0 ? null : failures.rate,
    };
  });
  const dropped = data.metrics.dropped_iterations?.values.count ?? 0;
  return { [`/out/${NAME}.json`]: JSON.stringify({ scenario: NAME, stages, dropped, raw: data }) };
}
