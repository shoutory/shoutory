// API latency of the key reads: each route is called a stated number of times after a warm-up and the p95 is judged
// against its own bound. The caller passes `call` (the helper of `perf/baseline/api-latency.mjs`), so this file needs no
// stack to be read or tested. The bounds are the ones the performance requirements state; a bound written "under" is
// strict and one written "up to" is inclusive. The writes are timed the same way, five runs each.
import { randomUUID } from "node:crypto";
import { draftOf } from "./stress-world.mjs";

const WARM_UPS = 10;
const READS = 200;
const SIGN_INS = 50;
const RANGE_DAYS = 61;
const DAY_MS = 86_400_000;

const percentile = (sorted, share) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)];
const round = (ms) => Math.round(ms * 10) / 10;

const get = (path, cookie) => (ctx) => ctx.call("GET", path(ctx), undefined, cookie?.(ctx));

/** The routes, in the order they are measured. `ids` holds the organization and workspace the data is seeded under. */
export const ROUTES = [
  {
    name: "sign-in",
    limitMs: 250,
    inclusive: true,
    reads: SIGN_INS,
    warmUps: 0,
    prepare: (ctx) => ctx.refill(),
    read: (ctx) => ctx.signIn(),
  },
  {
    name: "workspace list",
    limitMs: 50,
    inclusive: true,
    read: get(() => "/api/v1/workspaces?limit=50"),
  },
  {
    name: "post list",
    limitMs: 50,
    inclusive: true,
    read: get((ctx) => `/api/v1/workspaces/${ctx.ids.workspace}/posts?limit=50`),
  },
  {
    name: "calendar range",
    limitMs: 300,
    read: get((ctx) => {
      const from = new Date(ctx.now());
      const to = new Date(from.getTime() + RANGE_DAYS * DAY_MS);
      return `/api/v1/workspaces/${ctx.ids.workspace}/calendar?from=${from.toISOString()}&to=${to.toISOString()}`;
    }),
  },
  {
    name: "all-clients",
    limitMs: 300,
    read: get((ctx) => `/api/v1/organizations/${ctx.ids.organization}/all-clients?limit=50`),
  },
  {
    name: "approval inbox",
    limitMs: 300,
    read: get((ctx) => `/api/v1/organizations/${ctx.ids.organization}/all-clients/approvals?limit=50`),
  },
  {
    name: "portal read",
    limitMs: 300,
    read: get(
      () => "/api/portal/review",
      (ctx) => ctx.portalCookie,
    ),
  },
  {
    name: "audit search",
    limitMs: 300,
    read: get((ctx) => `/api/v1/workspaces/${ctx.ids.workspace}/audit-logs?limit=50`),
  },
];

/**
 * Opens a review link as a client does: the page hands out a nonce in a cookie, the token from the link goes back with it,
 * and the answer sets the device cookie that the portal reads need. Answers the cookie header for the reads.
 */
export async function openPortal({ call, link }) {
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
  if (!token) throw new Error("the review link carries no token");
  const page = await call("GET", "/api/portal/page", undefined, "");
  const opened = await call(
    "POST",
    "/api/portal/open",
    { token, nonce: page.json.data.nonce, remember: false },
    page.jar.join("; "),
  );
  const cookie = opened.jar.filter((line) => !line.endsWith("=")).join("; ");
  if (cookie === "") throw new Error("the review link set no device cookie");
  return cookie;
}

/** p95 and its bound for one series of times, or a miss with no value when nothing was read. */
export function judgeRoute(route, times) {
  if (times.length === 0) return { route: route.name, n: 0, p95: null, limitMs: route.limitMs, pass: false };
  const sorted = [...times].sort((a, b) => a - b);
  const p95 = round(percentile(sorted, 0.95));
  const pass = route.inclusive ? p95 <= route.limitMs : p95 < route.limitMs;
  return {
    route: route.name,
    n: sorted.length,
    p50: round(percentile(sorted, 0.5)),
    p95,
    max: round(sorted.at(-1)),
    limitMs: route.limitMs,
    pass,
  };
}

/** The summary's rows of the measured routes. A read that is refused throws, so a route's time is all a row judges. */
export const apiRows = (rows, label) =>
  rows.map((one) => ({
    name: `api ${one.route}${label}`,
    value: one.p95,
    limit: one.limitMs,
    unit: "ms",
    pass: one.pass,
    kind: "speed",
  }));

/** A write has no bound of its own: it is written beside the reads' budget, and over it is a finding. */
const WRITE_LIMIT_MS = 300;
export const WRITE_RUNS = 5;
// The posts of a day, so that no channel meets its daily limit.
const POSTS_A_DAY = 10;

const bearer = (key) => ({ authorization: `Bearer ${key}`, "content-type": "application/json" });
const postsOf = (ctx) => `/api/v1/workspaces/${ctx.write.workspace}/posts`;
const draft = (ctx) => JSON.stringify(draftOf(ctx.write, `measured ${randomUUID()}`));
const post = (path, headers, body) => ({ method: "POST", path, headers, body });

/** The request that makes a draft, and the post a client may schedule next. */
export const createRequest = (ctx) =>
  post(postsOf(ctx), { ...bearer(ctx.write.key), "idempotency-key": randomUUID() }, draft(ctx));

const toolCall = (key, name, args) =>
  post(
    "/mcp",
    {
      ...bearer(key),
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  );

const toolAnswered = (answer) =>
  answer.status === 200 && answer.text.includes('"result"') && !answer.text.includes('"isError":true');

const wallTime = (days) => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 16);

/** The id of the draft a create answered, or null when it made none. */
export const draftMade = (answer) => (answer.status === 201 ? JSON.parse(answer.text).data.id : null);

/** The writes a client makes, in the order they are measured; `search` is a tool call that reads. */
export const WRITES = [
  {
    name: "validate post",
    request: (ctx) => post(`${postsOf(ctx)}/validate`, bearer(ctx.write.key), draft(ctx)),
    ok: (answer) => answer.status === 200,
  },
  {
    name: "create post with an idempotency key",
    request: createRequest,
    ok: (answer) => answer.status === 201,
  },
  {
    name: "schedule_post over MCP",
    prepare: async (ctx) => draftMade(await ctx.send(createRequest(ctx))),
    request: (ctx, id, at) =>
      toolCall(ctx.write.key, "schedule_post", {
        idempotency_key: randomUUID(),
        workspace_id: ctx.write.workspace,
        post_id: id,
        at: wallTime(1 + Math.floor(at / POSTS_A_DAY)),
        timezone: "UTC",
      }),
    ok: (answer) => toolAnswered(answer) && answer.text.includes('"outcome":"scheduled"'),
  },
  {
    name: "search over MCP",
    request: (ctx) => toolCall(ctx.search.key, "search", { query: "Perf post" }),
    ok: toolAnswered,
  },
];

const ascending = (values) => [...values].sort((a, b) => a - b);
const middle = (sorted) =>
  sorted.length === 0
    ? null
    : round((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2);

/** Each run is `{ times, errors }`; the figure is the median of the runs' p95s, and the range is theirs. */
export function judgeWrite(route, runs) {
  const p95s = ascending(
    runs.filter((one) => one.times.length > 0).map((one) => round(percentile(ascending(one.times), 0.95))),
  );
  const errors = runs.reduce((sum, one) => sum + one.errors, 0);
  const p95 = middle(p95s);
  return {
    route,
    runs: p95s.length,
    n: runs.reduce((sum, one) => sum + one.times.length, 0),
    errors,
    p95,
    min: p95s[0] ?? null,
    max: p95s.at(-1) ?? null,
    limitMs: WRITE_LIMIT_MS,
    pass: errors === 0 && p95 !== null && p95 < WRITE_LIMIT_MS,
  };
}

/** The range and the errors of a judged figure, as one line. */
export const rangeNote = (judged) => {
  const range = judged.p95 === null ? "no call was answered" : `runs from ${judged.min} to ${judged.max} ms`;
  return `${range}; ${judged.errors} errors in ${judged.n + judged.errors} calls`;
};

export const writeRow = (judged) => ({
  name: `write ${judged.route} p95, median of ${judged.runs} runs`,
  value: judged.p95,
  limit: judged.limitMs,
  unit: "ms",
  pass: judged.pass,
  finding: true,
  note: rangeNote(judged),
});

async function timedRun(ctx, write, { run, calls }) {
  const times = [];
  let errors = 0;
  for (let at = run * calls; at < (run + 1) * calls; at += 1) {
    const made = write.prepare ? await write.prepare(ctx, at) : undefined;
    const answer = made === null ? null : await ctx.send(write.request(ctx, made, at));
    if (answer && write.ok(answer)) times.push(answer.ms);
    else errors += 1;
  }
  return { times, errors };
}

/**
 * Five runs of each write, each on emptied rate limits (`ctx.reset`). A refused or unanswered call is counted and not
 * timed. `ctx.send` answers `{ status, text, ms }`.
 */
export async function measureWrites(ctx, writes, { calls, log = () => undefined }) {
  const judged = [];
  for (const write of writes) {
    const runs = [];
    for (let run = 0; run < WRITE_RUNS; run += 1) {
      await ctx.reset();
      runs.push(await timedRun(ctx, write, { run, calls }));
    }
    judged.push(judgeWrite(write.name, runs));
    log(`${write.name}: p95 ${judged.at(-1).p95} ms, ${rangeNote(judged.at(-1))}`);
  }
  return judged;
}

/**
 * Times every route in order. A route whose call fails stops the run: a latency measured over errors says nothing.
 * `ctx` carries `call`, `ids`, `now`, and where a route needs them `signIn`, `refill` and `portalCookie`.
 */
export async function measureRoutes(ctx, routes = ROUTES, log = () => undefined) {
  const rows = [];
  for (const route of routes) {
    await route.prepare?.(ctx);
    for (let count = 0; count < (route.warmUps ?? WARM_UPS); count += 1) await route.read(ctx);
    const times = [];
    for (let count = 0; count < (route.reads ?? READS); count += 1) times.push((await route.read(ctx)).ms);
    rows.push(judgeRoute(route, times));
    log(`${route.name}: p95 ${rows.at(-1).p95} ms (limit ${route.limitMs} ms)`);
  }
  return rows;
}
