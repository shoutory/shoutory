// API latency of the key reads: each route is called a stated number of times after a warm-up and the p95 is judged
// against its own bound. The caller passes `call` (the helper of `perf/baseline/api-latency.mjs`), so this file needs no
// stack to be read or tested. The bounds are the ones the performance requirements state; a bound written "under" is
// strict and one written "up to" is inclusive.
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
