// Run alone after a build, from the repository root (needs Docker; refuses to start when another container runs):
//
//   node perf/baseline/api-latency.mjs [idle seconds, default 300]
//
// An organization holds at most 100 workspaces and the per-address sign-in bucket holds 60 tokens and refills
// one every 15 s, so there are 5 organizations and each size waits for the bucket before its 50 sign-ins.
// The helpers are exported for `perf/queue-load.mjs`; the measurement runs only when this file is the one started.
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { register } from "node:module";
import os from "node:os";
import { fileURLToPath } from "node:url";

// The e2e support files import each other without an extension, as the TypeScript compiler allows and Node does not.
// This hook tries the `.ts` file when a relative import is not found; every perf script that loads them imports this file.
register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(specifier, context, next) {
    try { return await next(specifier, context); }
    catch (error) {
      if (error.code === "ERR_MODULE_NOT_FOUND" && specifier.startsWith(".")) return next(specifier + ".ts", context);
      throw error;
    }
  }`)}`,
  import.meta.url,
);

const { startStack, printedAdminLink, APP_ORIGIN } = await import("../../e2e/support/stack.ts");
const { prepareSimulators, removeSimulatorFiles } = await import("../../e2e/fixtures/simulators.ts");
const { waitForLink } = await import("../../e2e/support/mail.ts");

// The app's own published port answers over plain http; the origin the app was told it has is the https one, which the
// app checks on a write, so the calls say it in their `origin` header and need no certificate.
export const APP_URL = "http://localhost:3000";

const ORGANIZATIONS = 5;
const PER_ORGANIZATION = 100;
const SIGN_INS = 50;
const LIST_READS = 200;
const BUCKET_REFILL_SECONDS = 660; // 41 tokens at one per 15 s, so 50 sign-ins fit again
const SIZES = [
  { label: "unconstrained" },
  { label: "2 vCPU / 2 GB", cpus: "2", memory: "2g" },
  { label: "1 vCPU / 1 GB", cpus: "1", memory: "1g" },
];

const log = (line) => process.stderr.write(`${line}\n`);
const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
// A docker call that exits with a failure stops the run: a measurement never goes on after a failed step.
export function docker(...args) {
  const ran = spawnSync("docker", args, { encoding: "utf8" });
  if (ran.status !== 0)
    throw new Error(`docker ${args[0]} failed (${ran.status}): ${ran.stderr.trim().slice(-300)}`);
  return ran.stdout.trim();
}

export const percentile = (sorted, share) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)];
/** p50, p95 and max of the values, or null when there are none: nothing observed is never written as a number. */
export const summary = (values) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const round = (ms) => Math.round(ms * 10) / 10;
  return {
    n: sorted.length,
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted.at(-1)),
  };
};

// An argument is a whole number above zero or the script refuses to run (a typo must not become NaN seconds).
export const wholeArgument = (index, fallback, name) => {
  const value = process.argv[index];
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0)
    throw new Error(`${name} must be a whole number above zero: "${value}"`);
  return number;
};

export const machine = () => ({
  cpu: os.cpus()[0]?.model,
  threads: os.cpus().length,
  ramGiB: Math.round(os.totalmem() / 2 ** 30),
  platform: `${os.type()} ${os.release()}`,
  node: process.version,
});

export function assertAlone() {
  if (docker("ps", "-q") !== "") throw new Error("another container is running: a measurement runs alone");
}

// The cookies the next call sends unless it is given its own.
export const session = { cookies: "" };
export const call = async (method, path, body, cookie = session.cookies, headers = {}) => {
  const started = performance.now();
  const answer = await fetch(`${APP_URL}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      origin: APP_ORIGIN,
      "X-Shoutory-Client": "web",
      cookie,
      // Many writes answer 400 without a key, and a create that may take one refuses all but a UUIDv7.
      ...(method === "GET" ? {} : { "idempotency-key": randomUUIDv7() }),
      ...headers,
    },
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body) }),
  });
  const ms = performance.now() - started;
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${method} ${path} answered ${answer.status}: ${text.slice(0, 400)}`);
  const jar = answer.headers.getSetCookie().map((line) => line.split(";")[0]);
  return { ms, jar, json: text ? JSON.parse(text) : undefined };
};

export function memoryMiB(id) {
  const [number, unit] = /([\d.]+)(KiB|MiB|GiB)/
    .exec(docker("stats", "--no-stream", "--format", "{{.MemUsage}}", id))
    .slice(1);
  return Math.round(Number(number) * { KiB: 1 / 1024, MiB: 1, GiB: 1024 }[unit] * 10) / 10;
}
export const containerOf = (project, service) =>
  docker(
    "ps",
    "-q",
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--filter",
    `label=com.docker.compose.service=${service}`,
  );

const newPerson = (name) => ({
  name,
  email: `perf-${randomBytes(4).toString("hex")}@e2e.test`,
  password: randomBytes(18).toString("base64url"),
});

async function signedIn(account) {
  const signIn = async () =>
    call("POST", "/api/auth/sign-in/email", { email: account.email, password: account.password });
  session.cookies = (await signIn()).jar.join("; ");
  return { account, signIn };
}

/** Makes the instance's admin with the link `admin link` prints and signs in; the cookies become the session's. */
export async function registerFounder(name) {
  const account = newPerson(name);
  // A measurement runs alone, so the one app container is the stack's.
  const app = docker("ps", "-q", "--filter", "label=com.docker.compose.service=shoutory");
  const token = new URL(printedAdminLink(app)).hash.slice(1);
  await call("POST", "/api/auth/admin-link", { token, ...account });
  return signedIn(account);
}

/** Signs a new person up, confirms the address from the mail catcher and signs in; needs sign-up open. */
export async function registerPerson(name) {
  const account = newPerson(name);
  await call("POST", "/api/auth/sign-up/email", account);
  const link = await waitForLink({ to: account.email, path: "/auth/verify" });
  await call("POST", "/api/auth/verify-email", {
    token: new URLSearchParams(new URL(link).hash.slice(1)).get("token"),
  });
  return signedIn(account);
}

// A person may make 10 organizations and workspaces a day and sign in 100 times a day: the measurement empties those
// buckets as the superuser so the counts can be made; no timed call is affected.
export const refillBuckets = (database) => () =>
  docker(
    "exec",
    database,
    "psql",
    "-U",
    "postgres",
    "-d",
    "shoutory",
    "-c",
    "DELETE FROM app.rate_buckets WHERE scope IN ('tenant_create', 'login_account', 'login_ip')",
  );

// The first organization already holds one workspace; the others are made here, 100 each.
export async function createWorkspaces(first, refill) {
  const creates = [];
  const organizations = [
    first,
    ...(
      await Promise.all(
        Array.from({ length: ORGANIZATIONS - 1 }, (_, at) =>
          call("POST", "/api/v1/organizations", { name: `perf org ${at + 2}`, type: "agency" }),
        ),
      )
    ).map((made) => made.json.data),
  ];
  for (const [at, organization] of organizations.entries()) {
    for (let count = at === 0 ? 1 : 0; count < PER_ORGANIZATION; count += 1) {
      refill();
      const made = await call("POST", "/api/v1/workspaces", {
        organization_id: organization.id,
        name: `perf ${at}-${count}`,
        default_tz: "UTC",
      });
      creates.push(made.ms);
    }
  }
  return creates;
}

const timedReads = async (path) => {
  const times = [];
  for (let count = 0; count < LIST_READS; count += 1) times.push((await call("GET", path)).ms);
  return summary(times);
};

async function measureSizes({ signIn, firstWorkspace, app, refill }) {
  const sizes = [];
  for (const [at, size] of SIZES.entries()) {
    if (size.cpus)
      docker("update", "--cpus", size.cpus, "--memory", size.memory, "--memory-swap", size.memory, app);
    if (at > 0) await sleep(BUCKET_REFILL_SECONDS);
    await sleep(10);
    refill();
    const signIns = [];
    for (let count = 0; count < SIGN_INS; count += 1) signIns.push((await signIn()).ms);
    sizes.push({
      size: size.label,
      signIn: summary(signIns),
      workspaceList: await timedReads("/api/v1/workspaces?limit=50"),
      postList: await timedReads(`/api/v1/workspaces/${firstWorkspace}/posts?limit=50`),
      channelList: await timedReads(`/api/v1/workspaces/${firstWorkspace}/channels?limit=50`),
      appMiB: memoryMiB(app),
    });
    log(
      `${size.label}: sign-in p95 ${sizes.at(-1).signIn.p95} ms, list p95 ${sizes.at(-1).workspaceList.p95} ms`,
    );
  }
  return sizes;
}

async function main() {
  const IDLE_SECONDS = wholeArgument(2, 300, "the idle seconds");
  assertAlone();
  const files = await prepareSimulators();
  const stack = startStack(files.env);
  try {
    process.env.SHOUTORY_E2E_MAIL_URL = stack.mailUrl;
    const app = containerOf(stack.project, "shoutory");
    const database = containerOf(stack.project, "postgres");

    const { signIn } = await registerFounder("perf owner");
    const first = (await call("POST", "/api/v1/organizations", { name: "perf org 1", type: "agency" })).json
      .data;
    const firstWorkspace = (
      await call("POST", "/api/v1/workspaces", {
        organization_id: first.id,
        name: "perf first",
        default_tz: "UTC",
      })
    ).json.data.id;

    log(`idle for ${IDLE_SECONDS} s with one organization and one workspace`);
    await sleep(IDLE_SECONDS);
    const idle = { appMiB: memoryMiB(app), databaseMiB: memoryMiB(database) };

    const refill = refillBuckets(database);
    const creates = await createWorkspaces(first, refill);
    const afterLoadMiB = memoryMiB(app);
    const sizes = await measureSizes({ signIn, firstWorkspace, app, refill });
    process.stdout.write(
      `${JSON.stringify({ machine: machine(), idleSeconds: IDLE_SECONDS, idle, afterLoadMiB, workspaces: ORGANIZATIONS * PER_ORGANIZATION, create: summary(creates), sizes })}\n`,
    );
  } finally {
    stack.down();
    removeSimulatorFiles(files);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
