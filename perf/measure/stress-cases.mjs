// The stress cases of the run with two copies of the API and two workers behind a balancer. Each one only observes: what it
// concludes is in `stress.mjs`, and what it saw is written to a file before that, however far the case got.
import { randomUUID } from "node:crypto";
import { APP_URL } from "../baseline/api-latency.mjs";
import { openStream } from "../calendar-kit.mjs";
import { seedPeople } from "./seed.mjs";
import {
  AFTER_FAULT_SECONDS,
  APIS,
  addressOf,
  aftermath,
  apiAnswers,
  apiOf,
  balancer,
  concluded,
  createMarked,
  dbNow,
  draftOf,
  heldCommit,
  IN_FLIGHT_SECONDS,
  OPEN_OVER_A_MINUTE,
  observing,
  onLoadClock,
  postsPath,
  publishing,
  REACH_SECONDS,
  RETRY_FOR_MS,
  request,
  requestTimes,
  rows,
  STEADY_MS,
  startedAt,
  startOf,
  underLoad,
  until,
  workerLogs,
  workersOf,
} from "./stress-world.mjs";
import { ledgerVerdicts, sampleDrain } from "./trouble.mjs";

const SAVERS = 20;
const CONTENTION_MS = 60_000;
const PAST_LEASE_MS = 30_000;
const WOKEN_MS = 30_000;
// The waits of the lost-process case, each at its longest. The first pause waits out the network's commit lease, which
// is 180 s for Discord (packages/providers/discord/src/manifest.ts).
const COMMIT_LEASE_SECONDS = 180;
const PAUSE_SECONDS = REACH_SECONDS + IN_FLIGHT_SECONDS + (PAST_LEASE_MS + WOKEN_MS) / 1000;
const BACK_SECONDS = 90;
// A stop with its grace, the seconds the balancer is watched, and the copy's return.
const RESTART_SECONDS = 30 + 15 + BACK_SECONDS;
// Four copies, each stopped and killed; and the last publish of the load, retried.
const LOST_PROCESS_SECONDS =
  COMMIT_LEASE_SECONDS + 2 * PAUSE_SECONDS + 8 * RESTART_SECONDS + RETRY_FOR_MS / 1000;
const STREAMS = 1000;
const STREAMS_PER_WORKSPACE_PERSON = 5;
const STREAM_RETRY_MS = 3000;
// The web app's own wait before it tries a refused stream again.
const STREAM_REFUSED_MS = 30_000;
const STREAMS_BACK_MS = 150_000;
// A copy reports each 30 s and is taken for gone after 90 s of silence.
const REPORTED_MS = 95_000;

// The most each case's load lasts. The phase limits are worked out from these.
export const LOAD_SECONDS = {
  case1: (STEADY_MS + CONTENTION_MS) / 1000 + AFTER_FAULT_SECONDS,
  case2: STEADY_MS / 1000 + LOST_PROCESS_SECONDS + AFTER_FAULT_SECONDS,
  case10: STEADY_MS / 1000 + STREAMS_BACK_MS / 1000 + AFTER_FAULT_SECONDS,
};

// The operations whose lease the copy at this address holds. A read-back it holds is unsettled already, so it is left out.
export const HELD_BY_SQL = `SELECT o.id FROM app.operations o
  WHERE o.lease_expires_at IS NOT NULL AND o.state <> 'reconciling'
    AND (SELECT host(n.client) FROM public.perf_writes n
          WHERE n.operation_id = o.id AND n.kind = 'operations' ORDER BY n.at DESC LIMIT 1) = $1`;

// Of those, the ones that went unsettled before they ended or were claimed again.
export const UNSETTLED_BY_STOP_SQL = `SELECT held.id FROM unnest($1::uuid[]) AS held(id)
  WHERE (SELECT n.state FROM public.perf_writes n
          WHERE n.operation_id = held.id AND n.kind = 'operations' AND n.at > to_timestamp($2)
            AND n.state IN ('claimed', 'published', 'failed', 'unknown_external_state', 'needs_human')
          ORDER BY n.at LIMIT 1) IN ('unknown_external_state', 'needs_human')`;

/** A lease taken while another attempt of the operation still held it, or a commit sent twice under one; must be empty. */
export const LEASED_TWICE_SQL = `SELECT DISTINCT a.operation_id FROM app.operation_attempts a
  JOIN app.operations o ON o.id = a.operation_id
  JOIN app.operation_attempts b ON b.operation_id = a.operation_id AND b.id <> a.id
  WHERE b.started_at >= a.started_at
    AND b.started_at < coalesce(a.finished_at, a.started_at + make_interval(secs => o.lease_seconds))
    AND (b.fencing_token <> a.fencing_token OR (a.step = 'commit' AND b.step = 'commit'))`;

const leasedTwice = async (world) => (await rows(world, LEASED_TWICE_SQL)).map((one) => one.operation_id);

// The versions a post still has. Only the newest 50 autosaves are kept, so the chain is read from the oldest of those on.
export const VERSIONS_SQL = `WITH kept AS (SELECT version_no, kind FROM app.post_versions WHERE post_id = $1)
  SELECT version_no FROM kept WHERE version_no >= coalesce((SELECT min(version_no) FROM kept
    WHERE kind = 'autosave' HAVING count(*) >= 50), 1) ORDER BY version_no`;

export const SETTLED_SQL = `SELECT
  (SELECT coalesce(sum((one ->> 'published')::int), 0)
     FROM jsonb_array_elements(app.publish_figures(clock_timestamp()) -> 'day') AS one)::int AS shown,
  (SELECT count(DISTINCT variant_id) FROM app.operations WHERE kind = 'publish' AND state = 'published')::int
    AS counted`;

export const COPIES_SQL = `SELECT w.name, w.started_at, w.stopped_at,
    coalesce((SELECT sum(m.total) FROM app.copy_minutes m WHERE m.copy_id = w.worker_id), 0)::int AS shown
  FROM app.worker_heartbeats w WHERE w.role = 'api' ORDER BY w.name, w.started_at`;

/** Each api copy's figure beside what its log counted. A copy followed by another of its name with no sign-off was killed. */
export function copyFigures(rows, timesOf) {
  return rows.map((row, at) => {
    const next = rows[at + 1]?.name === row.name ? rows[at + 1] : null;
    const until = next ? next.started_at.getTime() : Number.POSITIVE_INFINITY;
    const own = timesOf(row.name).filter((time) => time >= row.started_at.getTime() && time < until);
    const last = own.at(-1) ?? 0;
    return {
      name: row.name,
      started: row.started_at.getTime(),
      killed: next !== null && row.stopped_at === null,
      shown: row.shown,
      counted: own.length,
      lastHalfMinute: own.filter((time) => time > last - 30_000).length,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Browsing and publishing on two copies of each, with nothing disturbed.

export async function twoCopiesPhase(run, world) {
  const evidence = { case: "two", cuts: [], requests: [] };
  await observing({ run, world }, "case-two", evidence, async () => {
    const began = Date.now();
    evidence.load = await underLoad(world, "two", run.scale.stress.twoSeconds, () => Promise.resolve());
    evidence.apiAnswers = apiAnswers(world, began, Date.now());
    evidence.queue = [];
    await sampleDrain(world, Date.now(), evidence.queue, { untilNoneWaits: true });
  });
  // Nothing was disturbed and nothing is left to send, so every effect is one published post.
  await concluded(run, "case-two", evidence, () => ledgerVerdicts(world, "two copies", true));
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 1: twenty people save and schedule one post for a minute, while both workers publish.

async function saveAndSchedule(world, seen, org, saver, { post, marker, saves }, stop) {
  const base = `${postsPath(org.target)}/${post}`;
  const own = { ...org, cookie: saver.cookie };
  const count = (status) => {
    saves[status] = (saves[status] ?? 0) + 1;
  };
  for (let turn = 0; Date.now() < stop; turn += 1) {
    const tick = Date.now();
    const read = await request(world, seen, own, { what: "read a post", method: "GET", path: base });
    const saved = await request(world, seen, own, {
      what: "save a post",
      method: "PATCH",
      path: base,
      body: draftOf(org.target, `marked ${marker} ${saver.email} ${turn}`),
      etag: read.etag,
    });
    count(saved.status);
    if (turn % 5 === 4 && saved.etag) {
      const due = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16);
      const scheduled = await request(world, seen, own, {
        what: "schedule a post",
        method: "POST",
        path: `${base}/schedule`,
        body: { local_due: due },
        key: randomUUID(),
        etag: saved.etag,
      });
      count(scheduled.status);
    }
    // One save a second is inside a person's own autosave limit.
    await world.sleep(Math.max(0, 1000 - (Date.now() - tick)));
  }
}

export async function contentionPhase(run, world) {
  const org = world.leak[0];
  const seen = startOf(world);
  const evidence = { case: 1, cuts: [], saves: {} };
  await observing({ run, seen, world }, "case-1", evidence, async () => {
    const savers = await seedPeople({
      client: world.client,
      url: APP_URL,
      origin: world.origin,
      label: "saver",
      count: SAVERS,
      workspaces: [org.target.workspace],
    });
    const shared = await createMarked(world, seen, org);
    if (!shared.post) throw new Error("the shared post was not made");
    shared.sent.accepted = true;
    let span;
    const load = await underLoad(world, "case1", LOAD_SECONDS.case1, () =>
      publishing(world, seen, async () => {
        await world.sleep(STEADY_MS);
        const [overdue] = await rows(world, OPEN_OVER_A_MINUTE);
        evidence.overdue = Number(overdue.count);
        span = { began: Date.now(), from: await dbNow(world) };
        const stop = span.began + CONTENTION_MS;
        const work = { post: shared.post, marker: shared.sent.marker, saves: evidence.saves };
        await Promise.all(savers.map((saver) => saveAndSchedule(world, seen, org, saver, work, stop)));
        span.ended = Date.now();
      }),
    );
    evidence.load = load;
    evidence.fault = { began: onLoadClock(load, span.began), ended: onLoadClock(load, span.ended) };
    evidence.apiAnswers = apiAnswers(world, span.began, span.ended);
    const attempts = await rows(
      world,
      `SELECT host(client) AS client, count(*)::int AS count FROM public.perf_writes
         WHERE kind = 'operation_attempts' AND at > to_timestamp($1) GROUP BY client`,
      [span.from / 1000],
    );
    evidence.workerAttempts = Object.fromEntries(
      workersOf(world).map((worker) => [
        worker.name,
        attempts.find((one) => one.client === addressOf(world, worker.id))?.count ?? 0,
      ]),
    );
    evidence.versions = (await rows(world, VERSIONS_SQL, [shared.post])).map((one) => one.version_no);
    Object.assign(evidence, await aftermath(world, seen));
    // Asked after the drain, which claims too.
    evidence.leasedTwice = await leasedTwice(world);
  });
  await concluded(run, "case-1", evidence, () => ledgerVerdicts(world, "case 1", false));
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 2: a worker paused past its lease, and every copy stopped and killed.

/** The operations taken twice, without the one whose lease the case set back itself, which the query cannot tell apart. */
export function leasedElsewhere(found, pauses) {
  const setBack = pauses.find((one) => one.lease === "set back")?.operation;
  return found.filter((one) => one !== setBack);
}

// What an answer of a network is logged as when the database could not be reached to write it.
export const UNWRITTEN = "a provider's answer was not written";
const unwrittenIn = (world) => workerLogs(world).split(UNWRITTEN).length - 1;

// What stands once every stop and kill is over. `before` is the lines the workers had logged before the case.
const afterStops = async (world, pauses, before) => ({
  leasedTwiceAtEnd: leasedElsewhere(await leasedTwice(world), pauses),
  unwrittenAnswers: unwrittenIn(world) - before,
});

const RECEIPT_SQL = `SELECT observed_at AS at, observed_at > to_timestamp($2) AS woken FROM app.operation_evidence
  WHERE operation_id = $1 AND kind = 'accepted' AND level = 'receipt' ORDER BY observed_at DESC LIMIT 1`;

/** The newest receipt of a network's answer the operation holds, and whether it came after `woken`; or null. */
export async function receiptOf(world, operation, woken) {
  const [found] = await rows(world, RECEIPT_SQL, [operation, woken / 1000]);
  return found ? { at: found.at.getTime(), woken: found.woken } : null;
}

// Pauses the worker that holds a commit until its lease is over, then wakes it and notes what it still wrote.
async function pausedWorker(world, seen, org, lease, twice) {
  // Only this organization's commits are held, so the load beside goes on.
  await world.control({ do: "hold", rule: org.commits });
  let paused = null;
  try {
    const held = await heldCommit(world, seen, org);
    paused = workersOf(world).find((one) => addressOf(world, one.id) === held.client)?.id;
    if (!paused) throw new Error(`no worker has the address ${held.client}`);
    world.docker("pause", paused);
    let expired = held.lease_expires_at.getTime();
    if (lease === "waited") {
      await world.sleep(Math.max(0, expired + PAST_LEASE_MS - (await dbNow(world))));
    } else {
      // Before the lease is set back, which the query would report as a lease taken twice.
      twice.push(...(await leasedTwice(world)));
      expired = (await dbNow(world)) - 1000;
      await world.client.query(
        "UPDATE app.operations SET lease_expires_at = to_timestamp($2) WHERE id = $1",
        [held.id, expired / 1000],
      );
      await world.sleep(PAST_LEASE_MS);
    }
    await world.control({ do: "hold", rule: null });
    const leaseEnded = (await dbNow(world)) > expired;
    const woken = await dbNow(world);
    world.docker("unpause", paused);
    paused = null;
    await world.sleep(WOKEN_MS);
    // Every copy's writes, since who raised the token last decides whose claim a write stands under.
    const writes = await rows(
      world,
      `SELECT kind, state, token::int AS token, coalesce(host(client) = $2, false) AS own, leased,
              at > to_timestamp($3) AS woken
         FROM public.perf_writes WHERE operation_id = $1 ORDER BY at`,
      [held.id, held.client, woken / 1000],
    );
    const receipt = await receiptOf(world, held.id, woken);
    return { lease, leaseEnded, operation: held.id, token: Number(held.fencing_token), writes, receipt };
  } finally {
    await world.control({ do: "hold", rule: null });
    if (paused) world.docker("unpause", paused);
  }
}

// One copy stopped or killed, left down long enough for the balancer's figure (10 s old at most) to show it, then started.
async function restart(world, seen, copy, how, evidence) {
  const api = APIS.find((one) => one.name === copy.name);
  const before = startedAt(world, copy.id);
  if (how === "stop") {
    const at = await dbNow(world);
    const held = await rows(world, HELD_BY_SQL, [addressOf(world, copy.id)]);
    evidence.cleanStops.push({ copy: copy.name, at, held: held.map((one) => one.id) });
  }
  seen.cut = Boolean(api);
  const down = Date.now();
  let gaugeZero = false;
  try {
    world.docker(how, copy.id);
    for (let second = 0; second < 15; second += 1) {
      await world.sleep(1000);
      const gauges = balancer(world);
      if (api) gaugeZero ||= gauges[api.service] === 0;
      else if (APIS.some((one) => gauges[one.service] !== 1)) evidence.apisDownWithWorker += 1;
    }
  } finally {
    world.docker("start", copy.id);
  }
  if (api) await until(world, () => balancer(world)[api.service] === 1, `${copy.name} back`, BACK_SECONDS);
  else await world.sleep(10_000);
  if (api) evidence.cutSpans.push([down, Date.now()]);
  seen.cut = false;
  const newStart = startedAt(world, copy.id) !== before;
  evidence.restarts.push({ copy: copy.name, how, newStart, gaugeZero });
}

export async function lostProcessPhase(run, world) {
  const org = world.leak[0];
  const seen = startOf(world);
  const evidence = {
    case: 2,
    pauses: [],
    restarts: [],
    apisDownWithWorker: 0,
    leasedTwice: [],
    cleanStops: [],
    cutSpans: [],
  };
  await observing({ run, seen, world }, "case-2", evidence, async () => {
    const unwrittenBefore = unwrittenIn(world);
    let span;
    const work = async () => {
      await world.sleep(STEADY_MS);
      const [overdue] = await rows(world, OPEN_OVER_A_MINUTE);
      evidence.overdue = Number(overdue.count);
      span = { began: Date.now() };
      for (const lease of ["waited", "set back"])
        evidence.pauses.push(await pausedWorker(world, seen, org, lease, evidence.leasedTwice));
      const copies = [...APIS.map((one) => ({ name: one.name, id: apiOf(world, one) })), ...workersOf(world)];
      await publishing(world, seen, async () => {
        for (const copy of copies)
          for (const how of ["stop", "kill"]) await restart(world, seen, copy, how, evidence);
      });
      span.ended = Date.now();
    };
    // The load is stopped as soon as the tail after the work is over.
    const tail = { stopAfterSeconds: AFTER_FAULT_SECONDS };
    const load = await underLoad(world, "case2", LOAD_SECONDS.case2, work, tail);
    evidence.load = load;
    evidence.fault = { began: onLoadClock(load, span.began), ended: onLoadClock(load, span.ended) };
    evidence.cuts = evidence.cutSpans.map((one) => one.map((time) => onLoadClock(load, time)));
    Object.assign(evidence, await aftermath(world, seen));
    // Read after the drain: what a stop left behind goes unsettled only a lease later.
    evidence.cleanStopUnsettled = 0;
    for (const { held, at } of evidence.cleanStops)
      evidence.cleanStopUnsettled += (await rows(world, UNSETTLED_BY_STOP_SQL, [held, at / 1000])).length;
    const left = await rows(
      world,
      `SELECT state, count(*)::int AS count FROM app.operations
         WHERE state IN ('claimed', 'dispatching') GROUP BY state`,
    );
    evidence.leftOpen = Object.fromEntries(left.map((one) => [one.state, one.count]));
    Object.assign(evidence, await afterStops(world, evidence.pauses, unwrittenBefore));
  });
  await concluded(run, "case-2", evidence, () => ledgerVerdicts(world, "case 2", false));
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 18: what the administrator's figures say after the cases above, against what the harness can count itself.

const bothApis = (world) => APIS.map((one) => ({ name: one.name, id: apiOf(world, one) }));

export async function figuresPhase(run, world, apis = bothApis(world)) {
  await world.sleep(REPORTED_MS);
  const [targets] = await rows(world, SETTLED_SQL);
  const times = Object.fromEntries(apis.map((one) => [one.name, requestTimes(world.logsOf(one.id))]));
  const copies = copyFigures(await rows(world, COPIES_SQL), (name) => times[name] ?? []);
  await concluded(run, "case-18", { case: 18, targets, copies });
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 10: both api copies restarted under a thousand streams, each client coming back as the web app does.

// One client of a stream: it opens again after the stream ends, and waits longer after a refusal.
export function streamClient(workspace, cookie, open = openStream) {
  const client = { stream: null, ended: 0, next: 0, opening: false, events: 0, resets: 0 };
  client.tick = async (now) => {
    if (client.stream?.state.ended) {
      // What a stream that ended had received is kept, for the count over all the client's streams.
      client.events += client.stream.state.events;
      client.resets += client.stream.state.resets;
      client.stream = null;
      client.ended += 1;
      client.next = now + STREAM_RETRY_MS;
    }
    if (client.stream || client.opening || now < client.next) return;
    client.opening = true;
    try {
      client.stream = await open(workspace, cookie);
    } catch (error) {
      client.next = Date.now() + (error.status ? STREAM_REFUSED_MS : STREAM_RETRY_MS);
    }
    client.opening = false;
  };
  return client;
}

const openOf = (clients) => clients.filter((one) => one.stream && !one.stream.state.ended).length;

// Ticks the clients, a few hundred opening at a time at most, until `done` or the wait is over.
async function ticking(world, clients, done, ms) {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    const free = 200 - clients.filter((one) => one.opening).length;
    const due = clients.filter((one) => !one.stream && !one.opening && Date.now() >= one.next);
    for (const one of [...clients.filter((client) => client.stream), ...due.slice(0, free)])
      void one.tick(Date.now());
    if (done()) return true;
    await world.sleep(500);
  }
  return false;
}

export async function streamRestartPhase(run, world) {
  const people = await world.people();
  const workspaces = [...new Set(world.targets.map((one) => one.workspace))];
  const clients = Array.from({ length: STREAMS }, (_, at) =>
    streamClient(
      workspaces[Math.floor(at / people.length) % STREAMS_PER_WORKSPACE_PERSON],
      people[at % people.length].cookie,
    ),
  );
  const evidence = { case: 10, cuts: [], requests: [], streams: {} };
  try {
    await observing({ run, world }, "case-10", evidence, async () => {
      let span;
      const load = await underLoad(world, "case10", LOAD_SECONDS.case10, async () => {
        // The whole steady time, however soon the streams are open: the load needs its windows before the restart.
        await ticking(world, clients, () => false, STEADY_MS);
        evidence.streams.openBefore = openOf(clients);
        const [overdue] = await rows(world, OPEN_OVER_A_MINUTE);
        evidence.overdue = Number(overdue.count);
        span = { began: Date.now() };
        const endedBefore = clients.map((one) => one.ended);
        world.docker("restart", ...APIS.map((one) => apiOf(world, one)));
        span.ended = Date.now();
        const back = await ticking(
          world,
          clients,
          () => clients.every((one, at) => one.ended > endedBefore[at]) && openOf(clients) === STREAMS,
          STREAMS_BACK_MS,
        );
        evidence.streams.closed = clients.filter((one, at) => one.ended > endedBefore[at]).length;
        evidence.streams.backSeconds = back ? Math.round((Date.now() - span.ended) / 1000) : null;
      });
      evidence.load = load;
      evidence.fault = { began: onLoadClock(load, span.began), ended: onLoadClock(load, span.ended) };
    });
  } finally {
    for (const one of clients) one.stream?.close();
  }
  await concluded(run, "case-10", evidence);
}
