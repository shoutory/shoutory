// Run alone after a build, from the repository root (needs Docker; refuses to start when another container runs):
//
//   node perf/measure-approval.mjs [decisions, default 200]
//
// What a client's approval costs, on the e2e image stack with real API calls. One workspace has a Discord channel, a
// client contact with a live review grant and an approval rule whose only step is that client. The measurement has
// three parts:
//  - the portal reads of the client (the list of what waits, the shell and one request) with `decisions` + 10 requests
//    waiting, n = `decisions` after 10 warm-ups each; the budget is a p95 under 300 ms;
//  - the decision POST of the client, n = `decisions` after 10 warm-ups, recorded for information;
//  - the claim delay of posts that were due soon after the client approved them: `effect_started_at - due_at` of the
//    committing attempt, which must stay within 60 s.
// The per-grant allowance of decisions is emptied as the superuser every 50 decisions, outside the timed calls.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  assertAlone,
  call,
  containerOf,
  machine,
  registerFounder,
  summary,
  wholeArgument,
} from "./baseline/api-latency.mjs";
import { startStackFor } from "./queue-load.mjs";

const READ_BUDGET_MS = 300;
const CLAIM_BUDGET_S = 60;
const WARM_UPS = 10;
const DUE_POSTS = 10;
const DUE_MARGIN_MINUTES = 10;
const FAR_DAYS = 3;
const log = (line) => process.stderr.write(`${line}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const BASE = (workspace) => `/api/v1/workspaces/${workspace}`;
const withKey = () => ({ "idempotency-key": randomUUID() });

function psql(database, sql) {
  const ran = spawnSync(
    "docker",
    ["exec", "-i", database, "psql", "-U", "postgres", "-d", "shoutory", "-v", "ON_ERROR_STOP=1", "-At"],
    { encoding: "utf8", input: sql },
  );
  if (ran.status !== 0) throw new Error(`psql failed (${ran.status}): ${ran.stderr.trim().slice(-400)}`);
  return ran.stdout.trim();
}

async function prepareWorkspace(webhookToken, database) {
  const clear = () =>
    psql(
      database,
      "DELETE FROM app.rate_buckets WHERE scope IN ('tenant_create', 'connect_start', 'connect_callback')",
    );
  clear();
  const organization = (await call("POST", "/api/v1/organizations", { name: "approval org", type: "agency" }))
    .json.data;
  const made = { organization_id: organization.id, name: "approval", default_tz: "UTC" };
  const workspace = (await call("POST", "/api/v1/workspaces", made)).json.data.id;
  const secret = `https://discord.com/api/webhooks/9${"1".padStart(17, "0")}/${webhookToken}`;
  const channel = (await call("POST", `${BASE(workspace)}/connect/discord/secret`, { secret })).json.data
    .channel_id;
  return { workspace, channel };
}

// The Admin's side: the contact, the grant and its mail, and the rule with the client as its only step.
async function prepareClient(workspace) {
  const person = { email: `perf-client-${randomUUID().slice(0, 8)}@e2e.test`, name: "Perf Client" };
  const contact = (
    await call("POST", `${BASE(workspace)}/portal/contacts`, {
      email: person.email,
      display_name: person.name,
      locale: "en",
    })
  ).json.data.id;
  await call("POST", `${BASE(workspace)}/portal/grants`, {
    contact_id: contact,
    scope: "workspace_review_scope",
  });
  await call("PUT", `${BASE(workspace)}/approval-policy`, {
    expected_version: null,
    allow_owner_override: false,
    deletes_need_approval: false,
    covered_origins: null,
    steps: [{ kind: "portal", min_approvals: 1, contact_ids: [contact] }],
  });
  return person;
}

// The client opens the link the way the page does: a nonce first, then the open that sets the device cookie.
async function openAsClient(email) {
  const { waitForLink } = await import("../e2e/support/mail.ts");
  const link = await waitForLink({ to: email, path: "/review" });
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
  const page = await call("GET", "/api/portal/page", undefined, "");
  const nonceCookie = page.jar.join("; ");
  const opened = await call(
    "POST",
    "/api/portal/open",
    { token, nonce: page.json.nonce, remember: false },
    nonceCookie,
  );
  const cookie = opened.jar.filter((line) => !line.endsWith("=")).join("; ");
  if (cookie === "") throw new Error("the link set no device cookie");
  return cookie;
}

async function schedulePost(workspace, channel, text, due) {
  const draft = {
    draft: {
      variants: [
        { channel_id: channel, locale: null, post_type: "text", text, parts: [], settings: {}, media: [] },
      ],
    },
  };
  const post = (await call("POST", `${BASE(workspace)}/posts`, draft)).json.data;
  const when = { local_due: due.toISOString().slice(0, 16) };
  const done = await call("POST", `${BASE(workspace)}/posts/${post.id}/schedule`, when, undefined, withKey());
  const request = done.json.data.request_id;
  if (!request) throw new Error(`scheduling ${text} opened no approval request`);
  return request;
}

async function schedulePosts(workspace, channel, count, due, label) {
  const requests = [];
  for (let at = 0; at < count; at += 1)
    requests.push(await schedulePost(workspace, channel, `${label} ${at}`, due));
  return requests;
}

async function timedReads(path, cookie, reads) {
  for (let at = 0; at < WARM_UPS; at += 1) await call("GET", path, undefined, cookie);
  const times = [];
  for (let at = 0; at < reads; at += 1) times.push((await call("GET", path, undefined, cookie)).ms);
  return summary(times);
}

async function decideAll(requests, cookie, person, emptyAllowance) {
  const times = [];
  for (const [at, request] of requests.entries()) {
    if (at % 50 === 0) emptyAllowance();
    const body = { decision: "approve", name: person.name, email: person.email };
    times.push((await call("POST", `/api/portal/review/${request}/decide`, body, cookie)).ms);
  }
  return times;
}

// The posts whose due time came after the client's decision: how long the worker took to send each one.
async function claimDelays(database, workspace, expected, deadline) {
  const count = () =>
    Number(
      psql(
        database,
        `SELECT count(*) FROM app.operations WHERE workspace_id = '${workspace}' AND state = 'published'`,
      ),
    );
  while (Date.now() < deadline && count() < expected) await sleep(5_000);
  const rows = psql(
    database,
    `SELECT extract(epoch FROM a.effect_started_at - o.due_at)::float8
       FROM app.operations o JOIN app.operation_attempts a ON a.operation_id = o.id AND a.step = 'commit'
      WHERE o.workspace_id = '${workspace}'`,
  );
  return { published: count(), delays: rows === "" ? [] : rows.split("\n").map(Number) };
}

async function main() {
  const decisions = wholeArgument(2, 200, "the number of decisions");
  assertAlone();
  const stackModule = await import("../e2e/support/stack.ts");
  const simulatorModule = await import("../e2e/fixtures/simulators.ts");
  const { files, stack } = await startStackFor(stackModule, simulatorModule);
  try {
    const database = containerOf(stack.project, "postgres");
    await registerFounder("perf approval");
    const webhookToken = simulatorModule.simulators().discordWebhook.split("/").at(-1);
    const world = await prepareWorkspace(webhookToken, database);
    const person = await prepareClient(world.workspace);
    const cookie = await openAsClient(person.email);
    const result = await measure({ ...world, database, person, cookie, decisions });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    judge(result);
  } finally {
    stack.down();
    simulatorModule.removeSimulatorFiles(files);
  }
}

async function measure({ workspace, channel, database, person, cookie, decisions }) {
  const soon = new Date(Date.now() + DUE_MARGIN_MINUTES * 60_000);
  const far = new Date(Date.now() + FAR_DAYS * 86_400_000);
  log(
    `scheduling ${DUE_POSTS} posts due at ${soon.toISOString()} and ${decisions + WARM_UPS} due in ${FAR_DAYS} days`,
  );
  const emptyAllowance = () => psql(database, "DELETE FROM app.rate_buckets WHERE scope = 'portal_decide'");
  // The posts due soon are decided at once, so the long set-up and the timed reads that follow can never run past
  // their due time.
  const dueRequests = await schedulePosts(workspace, channel, DUE_POSTS, soon, "due soon");
  await decideAll(dueRequests, cookie, person, emptyAllowance);
  const farRequests = await schedulePosts(workspace, channel, decisions + WARM_UPS, far, "due later");

  log(`reading ${decisions} times per read`);
  const reads = {
    list: await timedReads("/api/portal/review", cookie, decisions),
    shell: await timedReads("/api/portal/shell", cookie, decisions),
    request: await timedReads(`/api/portal/review/${farRequests[0]}`, cookie, decisions),
  };
  const warm = await decideAll(farRequests.slice(0, WARM_UPS), cookie, person, emptyAllowance);
  const timed = await decideAll(farRequests.slice(WARM_UPS), cookie, person, emptyAllowance);
  log(`decided ${DUE_POSTS + warm.length + timed.length} requests; waiting for the due posts`);
  const claim = await claimDelays(database, workspace, DUE_POSTS, soon.getTime() + 5 * 60_000);

  return {
    machine: machine(),
    decisions,
    reads,
    decide: summary(timed),
    claim: { due: DUE_POSTS, published: claim.published, maxDelaySeconds: Math.max(...claim.delays, 0) },
  };
}

function judge(result) {
  const slow = Object.entries(result.reads).filter(([, one]) => !one || one.p95 >= READ_BUDGET_MS);
  if (slow.length > 0)
    throw new Error(`a portal read has a p95 of ${READ_BUDGET_MS} ms or more: ${slow.map(([name]) => name)}`);
  if (result.claim.published < DUE_POSTS || result.claim.maxDelaySeconds > CLAIM_BUDGET_S)
    throw new Error(
      `the due posts were not all sent within ${CLAIM_BUDGET_S} s: ${JSON.stringify(result.claim)}`,
    );
}

await main();
