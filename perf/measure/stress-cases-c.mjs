// The stress cases of the run on the base stack: floods of unproven callers, a spike of arrivals, slow and idle
// connections, calls past a principal's limit, and many users while others sign up. Each one only observes: what it
// concludes is in `stress.mjs`, and what it saw is written to a file before that, however far the case got.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Agent, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { crc32, deflateSync } from "node:zlib";
import { APP_URL, summary } from "../baseline/api-latency.mjs";
import { openPortal } from "./api.mjs";
import { ANSWER_LIMIT_MS } from "./k6/answer.js";
import { figuresPhase } from "./stress-cases.mjs";
import {
  AFTER_FAULT_SECONDS,
  ANSWER_WAIT_MS,
  APIS,
  apiOf,
  awaitedLater,
  concluded,
  inNode,
  OPEN_OVER_A_MINUTE,
  observing,
  onLoadClock,
  postsPath,
  rows,
  STEADY_MS,
  underLoad,
  until,
  workersOf,
} from "./stress-world.mjs";

const PORT = Number(new URL(APP_URL).port);
const agent = new Agent({ keepAlive: true, maxSockets: 500 });

/**
 * One request as a client of the public name sends it: `/mcp` refuses any other host, so the name is set here, which
 * `fetch` cannot do. No answer at all is status 0.
 */
export function exchange(world, { method = "GET", path, headers = {}, body }) {
  const began = Date.now();
  return new Promise((done) => {
    const ended = (status, answered = {}, text = "", error) =>
      done({ status, headers: answered, text, error, ms: Date.now() - began });
    const sent = httpRequest({
      host: "127.0.0.1",
      port: world.port ?? PORT,
      method,
      path,
      agent,
      headers: { host: world.publicHost, ...headers },
      signal: AbortSignal.timeout(ANSWER_WAIT_MS),
    });
    // Why there was none is kept: an unanswered request is a broken guarantee, and the reason says whose.
    const failed = (error) => ended(0, {}, "", error.code ?? error.name);
    // A kept connection the server closed just as it was used again took no request: a client sends it anew.
    sent.on("error", (error) => {
      if (error.code !== "ECONNRESET" || !sent.reusedSocket) return failed(error);
      return done(exchange(world, { method, path, headers, body }));
    });
    sent.on("response", (answer) => {
      let text = "";
      answer.setEncoding("utf8");
      answer.on("data", (piece) => {
        text += piece;
      });
      answer.on("error", failed);
      answer.on("end", () => ended(answer.statusCode, answer.headers, text));
    });
    sent.end(body);
  });
}

/** Sends `perSecond` requests a second for `seconds`, none waiting for another, and answers what each got. */
export async function atRate(world, { perSecond, seconds, send }) {
  const flying = [];
  const began = Date.now();
  let fired = 0;
  for (let tick = 1; tick <= seconds * 10; tick += 1) {
    for (const due = Math.round((tick * perSecond) / 10); fired < due; fired += 1) flying.push(send(fired));
    await world.sleep(Math.max(0, began + tick * 100 - Date.now()));
  }
  return Promise.all(flying);
}

/** The limits a `RateLimit` header says have nothing left: the ones a refusal came from. */
export const limitsOf = (header) =>
  [...String(header ?? "").matchAll(/"(\w+)";a=0;/g)].map(([, name]) => name);

// The requests the rule of unanswered requests has to see; the others are only counted.
export const unanswered = (what, answers) =>
  answers
    .filter((one) => one.status === 0 || one.ms > ANSWER_LIMIT_MS)
    .map((one) => ({
      what: one.error ? `${what} (${one.error})` : what,
      status: one.status,
      ms: one.ms,
    }));

const WEB = { "content-type": "application/json", "x-shoutory-client": "web" };
const webOf = (world, cookie) => ({ ...WEB, origin: world.origin, cookie });

// A person of their own with a workspace and keys; the sign-in is fresh, which creating a key asks for.
export async function principal(world, name, keys, address) {
  const { cookie } = await register(world, address);
  const create = async (path, body) => (await world.call("POST", path, body, cookie)).json.data;
  const org = await create("/api/v1/organizations", { name, type: "agency" });
  const workspace = await create("/api/v1/workspaces", {
    organization_id: org.id,
    name,
    default_tz: "UTC",
  });
  const made = [];
  for (let at = 0; at < keys; at += 1) {
    const key = { name: `${name} ${at}`, scopes: ["posts:read"], workspace_ids: [workspace.id] };
    made.push((await create(`/api/v1/organizations/${org.id}/api-keys`, key)).key);
  }
  return { cookie, workspace: workspace.id, keys: made };
}

const postsOf = (workspace) => `${postsPath({ workspace })}?limit=1`;
const bearer = (key, address) => ({ authorization: `Bearer ${key}`, "x-forwarded-for": address });

// ---------------------------------------------------------------------------------------------------------------------
// Case 6: one address floods as callers who prove nothing, while a person and a key from it go on.

const FLOOD_A_SECOND = 200;
const FLOOD_SECONDS = 45;
// As many as `floodsOf` builds.
const FLOODS = 4;
const ADDRESS = "203.0.113.6";
export const PROBE_EVERY_MS = 500;
const BUSY_SQL = `SELECT count(*)::int AS busy FROM pg_stat_activity
  WHERE datname = 'shoutory' AND state <> 'idle' AND usename LIKE 'shoutory\\_%'`;

/** What one flood came to: its answers, the probe beside it and the database's busiest moment. */
export function floodSummary(target, answers, probes, busy) {
  const statuses = Object.groupBy(answers, (one) => one.status);
  return {
    target,
    sent: answers.length,
    answered: answers.filter((one) => one.status > 0).length,
    statuses: Object.fromEntries(Object.entries(statuses).map(([status, list]) => [status, list.length])),
    byAddress: answers.filter((one) => one.status === 429 && limitsOf(one.headers.ratelimit).includes("ip"))
      .length,
    probeCalls: probes.length,
    probeP95Ms: summary(probes.map((one) => one.ms))?.p95 ?? null,
    busy: busy.length === 0 ? null : Math.max(...busy),
  };
}

// A picture of noise, so it has a size the media checks accept and derivatives that take reading.
export function noisePng(side = 256) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const row = side * 3 + 1;
  const raw = randomBytes(row * side);
  for (let at = 0; at < side; at += 1) raw[at * row] = 0;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// An image on a post of the first load channel, uploaded as the web app does it.
async function postedImage(world) {
  const { workspace, channel } = world.targets[0];
  const image = noisePng();
  const base = `/api/v1/workspaces/${workspace}`;
  const keyed = () => ({ "idempotency-key": randomUUID() });
  const send = async (path, body) => (await world.call("POST", path, body, world.helper, keyed())).json?.data;
  const registered = { file_name: "seen.png", mime: "image/png", byte_size: image.length };
  const sha256 = createHash("sha256").update(image).digest("hex");
  const media = await send(`${base}/media`, { ...registered, sha256 });
  const upload = new URL(media.url, APP_URL);
  const put = await exchange(world, {
    method: "PUT",
    path: `${upload.pathname}${upload.search}`,
    headers: { ...webOf(world, world.helper), "content-type": "application/octet-stream" },
    body: image,
  });
  if (put.status !== 200) throw new Error(`the upload answered ${put.status}`);
  await send(`${base}/media/${media.id}/complete`);
  await until(world, async () => (await rows(world, READY_SQL, [media.id])).length > 0, "a thumbnail", 120);
  const use = { media_id: media.id, alt_text: null, crop: null };
  const variant = { channel_id: channel, locale: null, post_type: "image", text: "seen", parts: [] };
  const post = await send(`${base}/posts`, {
    draft: { variants: [{ ...variant, settings: {}, media: [use] }] },
  });
  return { media: media.id, post: post.id, base, send };
}

const READY_SQL = `SELECT 1 FROM app.media_derivatives WHERE media_id = $1 AND profile = 'thumb' AND state = 'ready'`;
const REVIEW_SQL = `INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
  SELECT v.workspace_id, g.id, v.post_id, v.id, g.expires_at FROM app.post_versions v
    JOIN app.portal_grants g ON g.workspace_id = v.workspace_id AND g.portal_contact_id = $1 AND g.revoked_at IS NULL
   WHERE v.post_id = $2 ORDER BY v.id DESC LIMIT 1`;

// A client's live portal session and the image it may see.
async function portalReader(world) {
  const { media, post, base, send } = await postedImage(world);
  const email = `stress-client-${randomUUID().slice(0, 8)}@e2e.test`;
  const contact = await send(`${base}/portal/contacts`, { email, display_name: "Client", locale: "en" });
  await send(`${base}/portal/grants`, { contact_id: contact.id, scope: "workspace_review_scope" });
  const link = await world.mail({ to: email, path: "/review" });
  const cookie = await openPortal({ call: world.call, link });
  await world.client.query(REVIEW_SQL, [contact.id, post]);
  const path = `/api/portal/media/${media}/thumb`;
  const seen = await exchange(world, { path, headers: { cookie } });
  if (seen.status !== 200) throw new Error(`the portal's image answered ${seen.status}`);
  return { cookie, path };
}

// The authorize page at its dearest: a registered client, a resource, and a person signed in, which ends at the consent.
async function authorizeRequest(world, cookie) {
  const redirect = "http://127.0.0.1:9/callback";
  const registered = await exchange(world, {
    method: "POST",
    path: "/api/auth/oauth2/register",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.60" },
    body: JSON.stringify({
      client_name: "stress",
      application_type: "native",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
    }),
  });
  if (registered.status !== 201) throw new Error(`registering a client answered ${registered.status}`);
  const query = new URLSearchParams({
    response_type: "code",
    client_id: JSON.parse(registered.text).client_id,
    redirect_uri: redirect,
    scope: "posts:read",
    resource: `${world.origin}/api/v1`,
    code_challenge: createHash("sha256").update(randomUUID()).digest("base64url"),
    code_challenge_method: "S256",
    state: "stress",
  });
  const path = `/api/auth/oauth2/authorize?${query}`;
  const first = await exchange(world, { path, headers: { cookie } });
  if (!String(first.headers.location).includes("/oauth/consent"))
    throw new Error(`the authorize page answered ${first.status} to ${first.headers.location}`);
  return { path, headers: { cookie, "x-forwarded-for": ADDRESS } };
}

async function floodsOf(world, asker) {
  const portal = await portalReader(world);
  const authorize = await authorizeRequest(world, asker.cookie);
  const posts = postsOf(asker.workspace);
  const forged = { cookie: "__Secure-shoutory.session_token=unknown.value", "x-forwarded-for": ADDRESS };
  const unknownKey = bearer("unknown-key-value", ADDRESS);
  return [
    {
      target: "unknown callers",
      next: (at) => ({ path: posts, headers: at % 2 ? forged : unknownKey }),
    },
    { target: "readyz", next: () => ({ path: "/readyz", headers: { "x-forwarded-for": ADDRESS } }) },
    {
      target: "portal media",
      next: () => ({ path: portal.path, headers: { cookie: portal.cookie, "x-forwarded-for": ADDRESS } }),
    },
    { target: "authorize", next: () => authorize },
  ];
}

// A person's read and a key's read from the flooding address twice a second, and the database's busy connections.
async function probing(world, asker, over) {
  const posts = postsOf(asker.workspace);
  const who = [
    ["session", { cookie: asker.cookie, "x-forwarded-for": ADDRESS }],
    ["key", bearer(asker.keys[0], ADDRESS)],
  ];
  const probes = [];
  const busy = [];
  while (!over.done) {
    for (const [what, headers] of who)
      probes.push({ what, ...(await exchange(world, { path: posts, headers })) });
    busy.push((await rows(world, BUSY_SQL))[0].busy);
    await world.sleep(PROBE_EVERY_MS);
  }
  return { probes, busy };
}

async function flood(world, asker, { target, next }, evidence) {
  const over = { done: false };
  const beside = awaitedLater(probing(world, asker, over));
  const answers = await atRate(world, {
    perSecond: FLOOD_A_SECOND,
    seconds: FLOOD_SECONDS,
    send: (at) => exchange(world, next(at)),
  }).finally(() => {
    over.done = true;
  });
  const { probes, busy } = await beside;
  evidence.floods.push(floodSummary(target, answers, probes, busy));
  evidence.requests.push(...unanswered(`flood of ${target}`, answers), ...unanswered("probe", probes));
  evidence.probe.answered += probes.filter((one) => one.status === 200).length;
  evidence.probe.refused.push(
    ...probes
      .filter((one) => one.status === 429)
      .map((one) => ({ what: one.what, status: one.status, during: target })),
  );
}

const overdueNow = async (world) => Number((await rows(world, OPEN_OVER_A_MINUTE))[0].count);

// A case whose disturbance sits between the steady start and the tail of the load.
export async function disturbed(world, name, evidence, longestSeconds, disturb) {
  let span;
  const work = async () => {
    await world.sleep(STEADY_MS);
    evidence.overdue = await overdueNow(world);
    span = { began: Date.now() };
    await disturb();
    span.ended = Date.now();
  };
  const seconds = STEADY_MS / 1000 + longestSeconds + AFTER_FAULT_SECONDS;
  const load = await underLoad(world, name, seconds, work, { stopAfterSeconds: AFTER_FAULT_SECONDS });
  evidence.load = load;
  evidence.fault = { began: onLoadClock(load, span.began), ended: onLoadClock(load, span.ended) };
}

export async function floodPhase(run, world) {
  const evidence = { case: 6, cuts: [], requests: [], floods: [], probe: { answered: 0, refused: [] } };
  await observing({ run, world }, "case-6", evidence, async () => {
    const asker = await principal(world, "stress probe", 1, "198.18.0.1");
    const floods = await floodsOf(world, asker);
    await disturbed(world, "case6", evidence, DISTURBED_SECONDS.case6, async () => {
      for (const one of floods) await flood(world, asker, one, evidence);
    });
  });
  await concluded(run, "case-6", evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 7: arrivals go from 10 a second to 500 in 10 s, stay for a minute and drop; a client leaves after 10 s.

const AT_REST = 10;
const AT_PEAK = 500;
const stagesOf = (targets) => targets.map((target) => ({ duration: "10s", target }));
export const SPIKE_STAGES = stagesOf([
  ...Array(6).fill(AT_REST),
  ...Array(7).fill(AT_PEAK),
  ...Array(9).fill(AT_REST),
]);
const SPIKE_VUS = 2000;
const SPIKE_READY_VUS = 500;
// On the load's clock: the climb starts after six stages at rest, and the drop after the climb and six at the peak.
const SPIKE = { began: 60, ended: 130 };

/** The arrivals a ramping plan asks for: each stage goes in a straight line from the rate before it, which starts at 1. */
export const plannedArrivals = (stages) =>
  stages.reduce(
    (sum, stage, at) =>
      sum +
      (((at === 0 ? 1 : stages[at - 1].target) + stage.target) / 2) * Number.parseInt(stage.duration, 10),
    0,
  );

/** What the spike sent of its plan, and what its clients did about a slow answer. A second try is not an arrival. */
export function spikeFigures(load) {
  const total = (field) => load.stages.reduce((sum, stage) => sum + stage[field], 0);
  const retries = total("retries");
  return {
    planned: Math.round(plannedArrivals(SPIKE_STAGES)),
    sent: total("requests") - retries,
    dropped: load.dropped,
    gaveUp: total("gaveUp"),
    retries,
  };
}

export async function spikePhase(run, world) {
  const evidence = { case: 7, cuts: [], requests: [] };
  await observing({ run, world }, "case-7", evidence, async () => {
    const plan = {
      spike: { stages: SPIKE_STAGES, maxVus: SPIKE_VUS, readyVus: SPIKE_READY_VUS },
    };
    const work = async () => {
      await world.sleep(STEADY_MS);
      evidence.overdue = await overdueNow(world);
    };
    const load = await underLoad(world, "case7", 0, work, { plan });
    evidence.load = { scenarios: { spike: { stages: load.stages } } };
    evidence.fault = SPIKE;
    evidence.spike = spikeFigures(load);
  });
  await concluded(run, "case-7", evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 18 on this stack: the one api copy is killed, and the figures of the copy that was lost are read.

const SINCE_RESTART = 20;

export async function killedApiPhase(run, world) {
  const id = apiOf(world, APIS[0]);
  const name = world.docker("inspect", "-f", "{{.Config.Hostname}}", id);
  world.docker("kill", id);
  world.docker("start", id);
  await until(world, async () => (await exchange(world, { path: "/readyz" })).status === 200, "the api", 120);
  // The new copy needs calls of its own to count.
  for (let count = 0; count < SINCE_RESTART; count += 1)
    await exchange(world, {
      path: postsOf(world.targets[0].workspace),
      headers: { cookie: world.helper },
    });
  await figuresPhase(run, world, [{ name, id }]);
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 8: a thousand connections that send slowly or nothing, held past the longest timeout of the server.

const SLOW_CLIENTS = 1000;
const HELD_SECONDS = 420;
const CLOSED_BY_SECONDS = 360;
const SAMPLE_SECONDS = 10;
const SOCKET_TABLES =
  "const fs = require('fs'); for (const t of ['tcp', 'tcp6']) process.stdout.write(fs.readFileSync('/proc/net/' + t, 'utf8'))";

/** The established connections to a port in the kernel's socket tables, as `/proc/net/tcp` writes them. */
export function establishedOn(tables, port) {
  const local = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  return tables.split("\n").filter((line) => {
    const [, mine, , state] = line.trim().split(/\s+/);
    return mine?.endsWith(local) && state === "01";
  }).length;
}

// What each kind of slow client sends at once, and what it then adds every few seconds.
function slowRequests(world, at) {
  const host = `Host: ${world.publicHost}\r\n`;
  const signIn = [
    "POST /api/auth/sign-in/email HTTP/1.1\r\n",
    host,
    `Origin: ${world.origin}\r\nX-Shoutory-Client: web\r\nContent-Type: application/json\r\n`,
    `X-Forwarded-For: 198.18.${(at >> 8) & 255}.${at & 255}\r\nContent-Length: 1000\r\n\r\n{`,
  ].join("");
  return [
    { first: `GET /healthz HTTP/1.1\r\n${host}`, dripped: "X-Slow: 1\r\n" },
    { first: signIn, dripped: " " },
    { first: `GET /healthz HTTP/1.1\r\n${host}\r\n`, dripped: null },
  ][at % 3];
}

function slowClient(world, at) {
  const { first, dripped } = slowRequests(world, at);
  return new Promise((done, fail) => {
    const socket = connect(PORT, "127.0.0.1", () => {
      socket.write(first);
      done({ socket, drip: dripped && setInterval(() => socket.writable && socket.write(dripped), 10_000) });
    });
    // After the connect a reset is the server closing it, which is what the case waits for.
    socket.on("error", fail);
    socket.resume();
  });
}

// How long the count is still read after the last client connected, and how often.
export const SEEN_GRACE_MS = 15_000;
const SEEN_EVERY_MS = 500;

/**
 * The server's side lags behind the clients' (Docker's proxy accepts first, or a connection waits in the listen queue),
 * and it closes some of them within seconds. So the count is read from the first connection on: the highest is what was
 * seen, until it is a thousand over `start` or the grace after the last client connected is over.
 */
export async function watchSockets({ read, sleep, now = Date.now, start, connected }) {
  const began = now();
  let until = Number.POSITIVE_INFINITY;
  const ended = () => {
    until = now() + SEEN_GRACE_MS;
  };
  // A connection that failed ends the watch too; whoever awaits `connected` gets the failure.
  connected.then(ended, ended);
  const samples = [];
  let seen = 0;
  for (;;) {
    const sockets = read();
    samples.push({ ms: now() - began, sockets });
    seen = Math.max(seen, sockets);
    if (seen - start >= SLOW_CLIENTS || now() >= until) return { seen, samples };
    await sleep(SEEN_EVERY_MS);
  }
}

// Holds the clients and reads the containers: the sockets the server holds, and the memory of the api and the worker.
async function holdSlowClients(world, evidence) {
  const api = apiOf(world, APIS[0]);
  const app = [api, workersOf(world)[0].id];
  const sockets = () => establishedOn(inNode(world, api, SOCKET_TABLES), PORT);
  const memory = () => Math.round(app.reduce((sum, id) => sum + world.memory(id), 0));
  evidence.sockets = { start: sockets(), seen: null, after: null };
  const began = Date.now();
  const clients = [];
  const connected = Promise.all(
    Array.from({ length: SLOW_CLIENTS }, async (_, at) => clients.push(await slowClient(world, at))),
  );
  try {
    const { start } = evidence.sockets;
    const watch = { read: sockets, sleep: (ms) => world.sleep(ms), start, connected };
    Object.assign(evidence.sockets, await watchSockets(watch));
    await connected;
    for (let second = 0; second < HELD_SECONDS; second = (Date.now() - began) / 1000) {
      await world.sleep(SAMPLE_SECONDS * 1000);
      evidence.memoryMiB.push(memory());
      if (evidence.sockets.after === null && Date.now() - began >= CLOSED_BY_SECONDS * 1000)
        evidence.sockets.after = sockets();
    }
  } finally {
    for (const { socket, drip } of clients) {
      clearInterval(drip);
      socket.destroy();
    }
  }
}

export async function slowClientsPhase(run, world) {
  const evidence = { case: 8, cuts: [], requests: [], memoryMiB: [] };
  await observing({ run, world }, "case-8", evidence, async () => {
    await disturbed(world, "case8", evidence, DISTURBED_SECONDS.case8, () =>
      holdSlowClients(world, evidence),
    );
  });
  await concluded(run, "case-8", evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 14: one key and one person past their limits, then tool calls on two more keys past the person's share.

const LIMIT_SECONDS = 100;
const TOOLS_AFTER_SECONDS = 40;
const KEY_A_SECOND = 20;
const PERSON_A_SECOND = 40;

const toolCall = (workspace, key) => ({
  method: "POST",
  path: "/mcp",
  headers: {
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-11-25",
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "get_workspace_context", arguments: { workspace_id: workspace } },
  }),
});

/** What the calls of the case were refused with, and how many tool calls gave a result. */
export function limitFigures(reads, tools) {
  return {
    mcpAnswered: tools.filter((one) => one.status === 200 && one.text.includes('"result"')).length,
    refusals: [...reads, ...tools]
      .filter((one) => one.status > 0 && one.status !== 200)
      .map((one) => ({
        status: one.status,
        retryAfter: one.headers["retry-after"] ?? null,
        limits: limitsOf(one.headers.ratelimit),
      })),
  };
}

async function pastTheLimits(world, keys, person, evidence) {
  const rate = (perSecond, seconds, next) =>
    atRate(world, { perSecond, seconds, send: () => exchange(world, next) });
  const [first, ...others] = keys.keys;
  const read = { path: postsOf(keys.workspace), headers: { authorization: `Bearer ${first}` } };
  const own = { path: postsOf(person.workspace), headers: { cookie: person.cookie } };
  const tools = async () => {
    await world.sleep(TOOLS_AFTER_SECONDS * 1000);
    const seconds = LIMIT_SECONDS - TOOLS_AFTER_SECONDS;
    return (
      await Promise.all(others.map((key) => rate(KEY_A_SECOND, seconds, toolCall(keys.workspace, key))))
    ).flat();
  };
  const [byKey, byPerson, byTool] = await Promise.all([
    rate(KEY_A_SECOND, LIMIT_SECONDS, read),
    rate(PERSON_A_SECOND, LIMIT_SECONDS, own),
    tools(),
  ]);
  Object.assign(evidence, limitFigures([...byKey, ...byPerson], byTool));
  evidence.requests.push(...unanswered("call past a limit", [...byKey, ...byPerson, ...byTool]));
}

export async function limitsPhase(run, world) {
  const evidence = { case: 14, cuts: [], requests: [], refusals: [], mcpAnswered: 0 };
  await observing({ run, world }, "case-14", evidence, async () => {
    const keys = await principal(world, "stress keys", 3, "198.18.0.2");
    const person = await principal(world, "stress person", 0, "198.18.0.3");
    await disturbed(world, "case14", evidence, DISTURBED_SECONDS.case14, () =>
      pastTheLimits(world, keys, person, evidence),
    );
  });
  await concluded(run, "case-14", evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 15: 50, 100 and 200 users reading with think time while people sign up and make their first workspace.

// The first window only brings the users in, so it is not judged and nobody signs up in it.
const WARM_UP_STAGES = 1;
export const USER_STAGES = stagesOf([
  ...Array(WARM_UP_STAGES + 3).fill(50),
  ...Array(6).fill(100),
  ...Array(6).fill(200),
]);
const SIGN_UPS_A_SECOND = { 50: 1, 100: 4, 200: 8 };

/** The sign-ups beside each judged stage of the users' load: which stage, how many a second and for how long. */
export const signUpStages = () =>
  USER_STAGES.map((stage, at) => ({
    at,
    perSecond: SIGN_UPS_A_SECOND[stage.target],
    seconds: Number.parseInt(stage.duration, 10),
  })).slice(WARM_UP_STAGES);

const stepFailed = (step, status) => Object.assign(new Error(`${step} answered ${status}`), { step, status });

// The forwarded address of one sign-up, of a range no proxy list trusts, so the app reads it as the client.
const addressOfSignUp = (at) => `198.19.${(at >> 8) & 255}.${at & 255}`;

// A new person, signed up and in from `address`: their cookie, and `post` for what they do next from there. An address
// has a few sign-ups an hour, so no two people of a case share one.
async function register(world, address) {
  const from = { "x-forwarded-for": address };
  const post = async (step, path, body, cookie) => {
    const headers = { ...webOf(world, cookie ?? ""), ...from };
    const answer = await exchange(world, { method: "POST", path, headers, body: JSON.stringify(body) });
    if (answer.status < 200 || answer.status >= 300) throw stepFailed(step, answer.status);
    return answer;
  };
  const password = randomBytes(18).toString("base64url");
  const email = `stress-${randomUUID().slice(0, 13)}@e2e.test`;
  await post("sign up", "/api/auth/sign-up/email", { name: "Stress person", email, password });
  const link = await world.mail({ to: email, path: "/auth/verify" }).catch(() => {
    throw stepFailed("verification mail", 0);
  });
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
  await post("verify", "/api/auth/verify-email", { token });
  const signedIn = await post("sign in", "/api/auth/sign-in/email", { email, password });
  const cookie = signedIn.headers["set-cookie"].map((line) => line.split(";")[0]).join("; ");
  return { cookie, post };
}

/** A person's first minutes, from the form to a workspace; the step that was refused, or null. */
export async function signUp(world, at) {
  try {
    const { cookie, post } = await register(world, addressOfSignUp(at));
    const organization = { name: "Stress organization", type: "agency" };
    const org = JSON.parse((await post("organization", "/api/v1/organizations", organization, cookie)).text);
    const workspace = { organization_id: org.data.id, name: "first", default_tz: "UTC" };
    await post("workspace", "/api/v1/workspaces", workspace, cookie);
    return null;
  } catch (error) {
    if (!error.step) throw error;
    return { step: error.step, status: error.status };
  }
}

// Each judged stage of the users' load has its own rate of sign-ups beside it, started when the stage is.
async function signingUp(world, signups) {
  let next = 0;
  await Promise.all(
    signUpStages().map(async ({ at, perSecond, seconds }) => {
      signups.planned += perSecond * seconds;
      await world.sleep(at * seconds * 1000);
      await atRate(world, {
        perSecond,
        seconds,
        send: async () => {
          signups.started += 1;
          const refused = await signUp(world, next++);
          if (refused) signups.refused.push(refused);
          else signups.finished += 1;
        },
      });
    }),
  );
}

export async function manyUsersPhase(run, world) {
  const signups = { planned: 0, started: 0, finished: 0, refused: [] };
  const evidence = { case: 15, cuts: [], requests: [], signups };
  await observing({ run, world }, "case-15", evidence, async () => {
    const plan = {
      users: { stages: USER_STAGES, users: true, maxVus: Math.max(...USER_STAGES.map((one) => one.target)) },
    };
    const work = async () => {
      evidence.overdue = await overdueNow(world);
      await signingUp(world, signups);
    };
    const load = await underLoad(world, "case15", 0, work, { plan });
    evidence.load = { scenarios: { users: { stages: load.stages } } };
    // The three judged stages at 50 users are the steady start the later ones are compared with.
    evidence.warmUp = WARM_UP_STAGES;
    evidence.fault = { began: (WARM_UP_STAGES + 3) * 10, ended: USER_STAGES.length * 10 };
    evidence.users = { reached: load.vusReached };
  });
  await concluded(run, "case-15", evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// The longest each case's disturbance takes; the spike's and the users' loads have their own plans.

const DISTURBED_SECONDS = {
  case6: FLOODS * (FLOOD_SECONDS + 15),
  case8: HELD_SECONDS + 30,
  case14: LIMIT_SECONDS + 30,
};
const disturbedLoad = (seconds) => STEADY_MS / 1000 + seconds + AFTER_FAULT_SECONDS;
const planSeconds = (stages) => stages.reduce((sum, stage) => sum + Number.parseInt(stage.duration, 10), 0);

/** The most each case's load lasts. The phase limits are worked out from these. */
export const BASE_LOAD_SECONDS = {
  case6: disturbedLoad(DISTURBED_SECONDS.case6),
  case7: planSeconds(SPIKE_STAGES),
  case8: disturbedLoad(DISTURBED_SECONDS.case8),
  case14: disturbedLoad(DISTURBED_SECONDS.case14),
  case15: planSeconds(USER_STAGES),
};
