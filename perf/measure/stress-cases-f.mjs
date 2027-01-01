// The stress cases that each prove one fault: a name with no answer (F1), a network that refuses for minutes (F2), a post
// that ends its worker (F3), a transaction left open (F4), a receiver that never answers (F5) and posts that wait in a
// line (F6, F7). Each runs inside the steady load, leaves the stack as it found it and only observes: what it concludes is
// in `stress-rules-f.mjs`, and what it saw is written to a file before that, however far the case got.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { APP_URL } from "../baseline/api-latency.mjs";
import { plantStatements } from "../calendar-kit.mjs";
import { recordRefusals } from "./records.mjs";
import { atRate, disturbed, exchange, noisePng, PROBE_EVERY_MS, principal } from "./stress-cases-c.mjs";
import { receipts } from "./stress-cases-d.mjs";
import { connectBluesky, posted, publishRead } from "./stress-cases-e.mjs";
import { REFUSAL_SECONDS } from "./stress-rules-f.mjs";
import {
  AFTER_FAULT_SECONDS,
  concluded,
  containers,
  dbNow,
  draftOf,
  manifestOf,
  observing,
  postsPath,
  rows,
  STEADY_MS,
  startedAt,
  until,
} from "./stress-world.mjs";

// The most each case disturbs the stack for, in seconds.
const LONGEST = { F1: 300, F2: 1100, F3: 900, F4: 420, F5: 600, F6: 300, F7: 240 };

/** The most each case's load lasts. The phase limits are worked out from these. */
export const FAULT_CASE_SECONDS = Object.fromEntries(
  Object.entries(LONGEST).map(([name, seconds]) => [
    `case${name}`,
    STEADY_MS / 1000 + seconds + AFTER_FAULT_SECONDS,
  ]),
);

// Webhook numbers past those of the other suites' workspaces.
const NUMBERS = { F3: 300, F5: 310 };
const ENDED = new Set(["published", "failed", "missed", "unknown_external_state", "needs_human"]);
const STATUS_TOKEN = "measurement-status-token-of-no-worth";

// ---------------------------------------------------------------------------------------------------------------------
// What the rules read off times and deliveries.

// Two sends in flight together have no order: a post is passed only by one that ended before its own send started. One
// with no recorded start is read by its end, which counts more.
const passes = (later, earlier) => later.at <= (earlier.started ?? earlier.at);

/** How many posts went out before one that fell due more than `places` earlier. `posts` are in the order they fell due. */
export function outOfOrder(posts, places) {
  return posts.filter((one, at) =>
    posts.slice(0, Math.max(0, at - places)).some((earlier) => passes(one, earlier)),
  ).length;
}

/** Figures of a line, however near the passer: they show a long wait that the count above allows. */
export function lineDelays(posts) {
  const waited = posts.map((one, at) => {
    const first = Math.min(...posts.slice(at + 1).flatMap((later) => (passes(later, one) ? [later.at] : [])));
    return ((one.started ?? one.at) - first) / 1000;
  });
  return {
    mostPutBacks: Math.max(0, ...posts.map((one) => one.putBacks.length)),
    longestPassedSeconds: Math.max(0, ...waited),
  };
}

const PASSED_ROWS = 20;

/**
 * Where a line went out of order: each post that one counted above got ahead of, and the posts that passed it, with what
 * happened to each. Twenty rows at most, the passed posts first.
 */
export function passedRows(posts, places) {
  const passed = posts.filter((one, at) => posts.slice(at + places + 1).some((later) => passes(later, one)));
  const passers = posts.filter(
    (one, at) => !passed.includes(one) && passed.some((q) => posts.indexOf(q) < at && passes(one, q)),
  );
  return [...passed, ...passers].slice(0, PASSED_ROWS).map((one) => ({
    operation: one.operation,
    passed: passed.includes(one),
    due: one.due,
    commitStarted: one.started,
    commitEnded: one.at,
    putBack: one.putBacks.length,
    until: one.putBacks,
  }));
}

// When each commit began, and each time an operation that was taken went back to wait, with the time it waits for.
const STARTS_SQL = `SELECT operation_id AS operation, extract(epoch FROM max(started_at))::float8 * 1000 AS started
  FROM app.operation_attempts WHERE operation_id = ANY ($1::uuid[]) AND step = 'commit' GROUP BY 1`;
const PUT_BACKS_SQL = `SELECT operation_id AS operation, extract(epoch FROM until)::float8 * 1000 AS until
  FROM (SELECT operation_id, state, until, at, lag(state) OVER (PARTITION BY operation_id ORDER BY at) AS was
    FROM public.perf_writes WHERE kind = 'operations' AND operation_id = ANY ($1::uuid[])) AS w
  WHERE state IN ('pending', 'retry_wait') AND was IN ('claimed', 'processing', 'dispatching') ORDER BY at`;

async function lineHistory(world, posts) {
  const ids = posts.map((one) => one.operation);
  const starts = await rows(world, STARTS_SQL, [ids]);
  const putBacks = await rows(world, PUT_BACKS_SQL, [ids]);
  return posts.map((one) => ({
    ...one,
    started: starts.find((start) => start.operation === one.operation)?.started ?? null,
    putBacks: putBacks.filter((back) => back.operation === one.operation).map((back) => back.until),
  }));
}

/**
 * When the try under way was claimed: the first `claimed` write since the post last had another state. A try can write
 * `claimed` twice, and may move on before it sends. `writes` are the operation's writes up to the send, in order.
 */
export function claimedAt(writes) {
  const states = (writes ?? []).map((write) => write.state);
  let from = states.lastIndexOf("claimed");
  if (from === -1) return null;
  while (states[from - 1] === "claimed") from -= 1;
  return writes[from].at;
}

// The earliest claim among the sends of a span that starts at a send with a claim: they may start in another order than
// they claimed.
const spanStart = (span) =>
  Math.min(...span.map((send) => send.claimed).filter((claimed) => claimed !== null));

/**
 * How many of the sends were more than a bucket of one of the network's limits gives. The bucket counts from when a
 * sender takes its place, so from the earliest claim of a run of sends to the start of its last, all counted, at most the
 * whole burst and what has refilled in between. A send with no recorded claim starts no such run.
 */
export function overRate(sends, limits) {
  const sorted = [...sends].sort((a, b) => a.at - b.at);
  return sorted.filter((send, at) =>
    limits.some(({ max, windowSeconds }) =>
      sorted.slice(0, at + 1).some((first, from) => {
        if (first.claimed === null) return false;
        const claimed = spanStart(sorted.slice(from, at + 1));
        const refilled = (max * (send.at - claimed)) / (windowSeconds * 1000);
        return at - from + 1 > max + refilled;
      }),
    ),
  ).length;
}

export const LOCK_REFUSED = [
  '"queue":"ensure_partitions"',
  "canceling statement due to lock timeout",
  "job failed",
];

/** Whether the log holds the partition job's failure on a lock it could not take in time. */
export const lockRefused = (logs) =>
  logs.split("\n").some((line) => LOCK_REFUSED.every((said) => line.includes(said)));

/** Whether a delivery carries the signature the endpoint's secret gives its time and body. */
export function signedBy(secret, { signature, body }) {
  const [, time, value] = /^t=(\d+),v1=([0-9a-f]{64})/.exec(signature ?? "") ?? [];
  return value === createHmac("sha256", secret).update(`${time}.${body}`).digest("hex");
}

// ---------------------------------------------------------------------------------------------------------------------
// Planting posts and reading where they stand.

const MEMBER_SQL = "SELECT user_id FROM app.workspace_members WHERE workspace_id = $1 LIMIT 1";
// The planted rows are told apart from the load's own posts by the hash the planting gives each version.
const PLANTED_SQL = `SELECT p.id FROM app.posts p
  JOIN app.post_versions v ON v.workspace_id = p.workspace_id AND v.id = p.current_version_id
  WHERE p.workspace_id = $1 AND p.created_at >= $2
    AND v.snapshot_hash = sha256(convert_to('calendar load ' || p.id::text, 'UTF8'))`;
const PUBLICATIONS_SQL = `SELECT p.id AS post, 'm-' || p.current_version_id AS marker, o.id AS operation, o.state,
    o.reason_code AS reason, o.next_attempt_at AS next,
    v.channel_id AS channel, extract(epoch FROM o.due_at)::float8 * 1000 AS due,
    (SELECT extract(epoch FROM max(a.finished_at))::float8 * 1000 FROM app.operation_attempts a
      WHERE a.operation_id = o.id AND a.step = 'commit') AS at
  FROM app.operations o
  JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
  JOIN app.posts p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
  WHERE o.kind = 'publish' AND p.id = ANY ($1::uuid[]) ORDER BY o.due_at, o.id`;

const nowSql = async (world) => (await rows(world, "SELECT clock_timestamp() AS at"))[0].at;

/** Posts due `inSeconds` from now, spread over `overSeconds`, on each target `count` times; their ids. */
async function plantDue(world, targets, inSeconds, overSeconds = 1) {
  const ids = [];
  for (const { workspace, channel, count } of targets) {
    const since = await nowSql(world);
    const author = (await rows(world, MEMBER_SQL, [workspace]))[0].user_id;
    // The planting counts from the start of this minute.
    const from = ((since.getTime() % 60_000) / 1000 + inSeconds) / 86_400;
    const plant = { workspace, channel, count, author, from, to: from + overSeconds / 86_400 };
    for (const statement of plantStatements({ ...plant, labels: 0, marked: true }))
      await world.client.query(statement);
    ids.push(...(await rows(world, PLANTED_SQL, [workspace, since])).map((one) => one.id));
  }
  return ids;
}

const publications = (world, posts) => rows(world, PUBLICATIONS_SQL, [posts]);

// Waits until every post has ended, however it ended, or `seconds` are over, and answers where each stands.
async function ended(world, posts, seconds, each = async () => undefined) {
  const stop = Date.now() + seconds * 1000;
  for (;;) {
    const found = await publications(world, posts);
    await each(found);
    const over = found.length >= posts.length && found.every((one) => ENDED.has(one.state));
    if (over || Date.now() >= stop) return found;
    await world.sleep(1000);
  }
}

const published = (found) => found.filter((one) => one.state === "published");
const latestSeconds = (found) => Math.max(0, ...published(found).map((one) => (one.at - one.due) / 1000));
const summed = (asked, found) => ({
  asked,
  published: published(found).length,
  latestSeconds: latestSeconds(found),
});

async function receivedTwice(world, found) {
  const markers = found.map((one) => one.marker);
  return receipts(await world.seen(), markers).twice.length;
}

const onLoad = (world, count, each = 1) =>
  world.targets.slice(0, count).map((target) => ({ ...target, count: each }));

async function faultCase(run, world, number, work) {
  const name = `case-${number.toLowerCase()}`;
  const evidence = { case: number, cuts: [], requests: [] };
  // What a case answers is the record it wants made, once its load has stopped.
  let record;
  await observing({ run, world }, name, evidence, () =>
    disturbed(world, `case${number}`, evidence, LONGEST[number], async () => {
      record = await work(world, evidence);
    }),
  );
  if (typeof record === "function") await record(run);
  await concluded(run, name, evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// F1: a webhook endpoint under a name the DNS server never answers, while other posts fall due.

const LOST_HOST = "hook.lost.test";
const EVENTS_F1 = 50;
const OTHERS_F1 = 30;
const PROBE_ADDRESS = "198.18.0.21";

const endpointsPath = (workspace) => `/api/v1/workspaces/${workspace}/webhook-endpoints`;
const endpoint = (world, workspace, url) =>
  posted(world, endpointsPath(workspace), { url, event_types: ["post.created"] });

// A delete names the version it saw, which failed deliveries move on, so it is read just before.
async function removeEndpoint(world, workspace, id) {
  const path = `${endpointsPath(workspace)}/${id}`;
  const { version } = (await world.call("GET", path, undefined, world.helper)).json.data;
  await world.call("DELETE", path, undefined, world.helper, { "if-match": `"${version}"` });
}

const WEB = { "content-type": "application/json", "x-shoutory-client": "web" };
const webOf = (world) => ({ ...WEB, origin: world.origin, cookie: world.helper });

// A draft of its own, whose creation is one event; the answer's status and id.
async function draft(world, target) {
  const answer = await exchange(world, {
    method: "POST",
    path: postsPath(target),
    headers: { ...webOf(world), "idempotency-key": randomUUID() },
    body: JSON.stringify(draftOf(target, `event ${randomUUID()}`)),
  });
  return answer.status === 201 ? JSON.parse(answer.text).data.id : undefined;
}

// A draft the app did not take has no id, and made no event.
const tally = (drafts) => ({ asked: drafts.length, made: drafts.filter(Boolean).length });

async function probing(world, probe, until) {
  const person = await principal(world, "stress lost name probe", 1, PROBE_ADDRESS);
  const headers = { authorization: `Bearer ${person.keys[0]}`, "x-forwarded-for": PROBE_ADDRESS };
  const path = `${postsPath({ workspace: person.workspace })}?limit=1`;
  while (!until.over) {
    const { status } = await exchange(world, { path, headers });
    probe.answered += status > 0 ? 1 : 0;
    probe.unavailable += status === 503 ? 1 : 0;
    probe.refused += status > 0 && status !== 200 && status !== 503 ? 1 : 0;
    await world.sleep(PROBE_EVERY_MS);
  }
}

const TIMED_OUT_SQL = `SELECT count(*)::int AS count FROM app.operation_attempts
  WHERE error_class = 'connect_timeout' AND started_at >= $1`;
const DELIVERED_SQL = `SELECT count(*)::int AS count FROM app.webhook_deliveries
  WHERE endpoint_id = $1 AND status = 'delivered'`;

async function lostName(world, evidence) {
  const since = await nowSql(world);
  const target = world.targets[0];
  const made = await endpoint(world, target.workspace, `https://${LOST_HOST}/in`);
  evidence.probe = { answered: 0, unavailable: 0, refused: 0 };
  const beside = { over: false };
  const probe = probing(world, evidence.probe, beside);
  probe.catch(() => undefined);
  try {
    const others = await plantDue(world, onLoad(world, 10, OTHERS_F1 / 10), 10, 30);
    const drafts = [];
    for (let at = 0; at < EVENTS_F1; at += 1) drafts.push(await draft(world, target));
    evidence.events = tally(drafts);
    evidence.others = summed(OTHERS_F1, await ended(world, others, 180));
  } finally {
    beside.over = true;
    await probe;
  }
  evidence.connectTimeouts = (await rows(world, TIMED_OUT_SQL, [since]))[0].count;
  evidence.delivered = (await rows(world, DELIVERED_SQL, [made.id]))[0].count;
  evidence.dnsAsked = world.logsOfBoth(containers(world, "dns")[0]).includes("lost.test");
  await removeEndpoint(world, target.workspace, made.id);
}

// ---------------------------------------------------------------------------------------------------------------------
// F2: every commit of one network refused for five minutes.

const REFUSING_SECONDS = 300;
const POSTS_F2 = 60;
const WORN_F2 = 10;
const ARMED_AHEAD = 5;
const REFUSAL = { kind: "respond", status: 429, retryAfter: "2" };
// Four refusals already behind them, as rows the ledger would have written.
const WEAR_SQL = [
  "UPDATE app.operations SET attempt_count = 4 WHERE id = ANY ($1::uuid[])",
  `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, started_at,
     finished_at, http_status, error_class, effect)
   SELECT o.workspace_id, o.id, n, 'commit', 0, clock_timestamp() - interval '1 hour',
     clock_timestamp() - interval '1 hour', 429, 'rate_limited', 'none'
   FROM app.operations o, generate_series(1, 4) AS n WHERE o.id = ANY ($1::uuid[])`,
];
// The load publishes on the same channels, so a refusal is read whoever's post took it.
const REFUSALS_SQL = `SELECT o.id AS operation, o.channel_id AS channel, o.state,
    extract(epoch FROM a.finished_at)::float8 * 1000 AS at
  FROM app.operation_attempts a
  JOIN app.operations o ON o.workspace_id = a.workspace_id AND o.id = a.operation_id
  WHERE o.channel_id = ANY ($1::uuid[]) AND o.kind = 'publish' AND a.error_class = 'rate_limited'
    AND a.started_at >= $2 ORDER BY a.finished_at`;
// Posts not yet refused or sent, with what the claim orders them by.
const UNTRIED_SQL = `SELECT id AS operation, channel_id AS channel, priority,
    extract(epoch FROM next_attempt_at)::float8 * 1000 AS next, extract(epoch FROM due_at)::float8 * 1000 AS due
  FROM app.operations
  WHERE channel_id = ANY ($1::uuid[]) AND kind = 'publish' AND state = 'pending' AND attempt_count = 0`;
const LOCK_UNTRIED_SQL = `SELECT o.id FROM app.operations AS o
  WHERE o.id = ANY ($1::uuid[]) AND o.state = 'pending' AND o.attempt_count = 0
    AND NOT EXISTS (SELECT 1 FROM app.operation_attempts AS a WHERE a.operation_id = o.id)
  FOR UPDATE SKIP LOCKED`;
const LINE_SQL = `SELECT o.id AS operation, o.channel_id AS channel, o.state, o.priority,
    extract(epoch FROM o.due_at)::float8 * 1000 AS due,
    (SELECT extract(epoch FROM max(a.finished_at))::float8 * 1000 FROM app.operation_attempts a
      WHERE a.operation_id = o.id AND a.step = 'commit') AS at
  FROM app.operations o
  WHERE o.channel_id = ANY ($1::uuid[]) AND o.kind = 'publish' AND o.part_index = 0 AND o.due_at >= $2`;
const SENDS_SQL = `SELECT v.channel_id AS channel, extract(epoch FROM a.started_at)::float8 * 1000 AS at,
    (SELECT json_agg(json_build_object('state', w.state, 'at', extract(epoch FROM w.at)::float8 * 1000) ORDER BY w.at)
      FROM public.perf_writes w WHERE w.operation_id = o.id AND w.kind = 'operations' AND w.at <= a.started_at) AS writes
  FROM app.operation_attempts a
  JOIN app.operations o ON o.workspace_id = a.workspace_id AND o.id = a.operation_id
  JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
  WHERE v.channel_id = ANY ($1::uuid[]) AND a.step = 'commit' AND a.started_at >= $2`;

async function sendsOver(world, channels, since, network) {
  const found = await rows(world, SENDS_SQL, [channels, since]);
  const sends = found.map((one) => ({ ...one, claimed: claimedAt(one.writes) }));
  const byChannel = Object.values(Object.groupBy(sends, (one) => one.channel));
  const { rateLimits } = manifestOf(network);
  return {
    overRate: byChannel.reduce((sum, one) => sum + overRate(one, rateLimits), 0),
    unclaimed: sends.filter((one) => one.claimed === null).length,
  };
}

/** The post that stands first on each channel, in the order the claim takes them. */
export function standingFirst(waiting) {
  const inOrder = [...waiting].sort(
    (a, b) =>
      b.priority - a.priority || a.next - b.next || a.due - b.due || a.operation.localeCompare(b.operation),
  );
  return Object.values(Object.groupBy(inOrder, (one) => one.channel)).map((own) => own[0].operation);
}

// Keeps a few refusals armed ahead of what the network has been sent, since an armed one cannot be taken back.
async function refusing(world, seconds) {
  const start = (await world.control({ do: "state" })).discord.requestsSeen;
  let armed = 0;
  for (const stop = Date.now() + seconds * 1000; Date.now() < stop; ) {
    const seen = (await world.control({ do: "state" })).discord.requestsSeen - start;
    for (; armed - seen < ARMED_AHEAD; armed += 1)
      await world.control({ do: "arm", provider: "discord", operation: "commit", fault: REFUSAL });
    await world.sleep(1000);
  }
}

// The longest the case waits once the network stops refusing: a refusal armed before that and met late by a post that
// had the longest wait behind it starts one such wait more.
const MOST_WAIT_F2 = 730;
// Past the limit by this much, so that a post published just over it is still read and said to be late.
const PAST_LIMIT_SECONDS = 2;

/**
 * The publishes standing in each channel's line with the case's own: due no later than the case's last there, or sent
 * before `leftBy` as publish-now posts, which the claim takes first; and not gone when the case's first fell due.
 */
export function standingInLine(line, own, leftBy = Infinity) {
  const dues = Object.groupBy(own, (one) => one.channel);
  return line.filter((one) => {
    const times = (dues[one.channel] ?? []).map((post) => post.due);
    const waited = one.at === null ? !ENDED.has(one.state) : one.at >= Math.min(...times);
    const ahead = one.due <= Math.max(...times) || (one.priority && one.at !== null && one.at < leftBy);
    return times.length > 0 && ahead && waited;
  });
}

/** What a channel's line costs at the network's rate for one post of it, or for one not yet out. */
export function rateOfLine(line, own, rateLimits) {
  const mine = Object.groupBy(own, (one) => one.channel);
  return (channel, post) =>
    rateSeconds(standingInLine(line, mine[channel] ?? [], post?.at ?? Infinity), rateLimits);
}

const latestOn = (refusals, channel, by = Infinity) =>
  Math.max(...refusals.filter((one) => one.channel === channel && one.at <= by).map((one) => one.at));

/**
 * The published post furthest past its channel's rate, each timed from the later of its due time and the last refusal
 * there before it went out.
 */
export function sinceOwnRefusal(found, refusals, rateOf) {
  const furthest = furthestPast(found, refusals, rateOf);
  if (!furthest) return { secondsAfterRefusals: 0, rateSeconds: 0 };
  return { secondsAfterRefusals: furthest.seconds, rateSeconds: furthest.rate };
}

const furthestPast = (found, refusals, rateOf) =>
  published(found)
    .map((post) => {
      const from = Math.max(post.due, latestOn(refusals, post.channel, post.at));
      return { post, seconds: (post.at - from) / 1000, rate: rateOf(post.channel, post) };
    })
    .sort((a, b) => b.seconds - b.rate - (a.seconds - a.rate))[0];

/** The post `sinceOwnRefusal` judged, with the refusal on its channel it was timed from; null when none was published. */
export function worstSinceRefusal(found, refusals, rateOf) {
  const furthest = furthestPast(found, refusals, rateOf);
  if (!furthest) return null;
  const { operation, channel, due, at } = furthest.post;
  const refused = latestOn(refusals, channel, at);
  return { operation, channel, due, at, refusedAt: Number.isFinite(refused) ? refused : null };
}

export const timesRefused = (refusals) =>
  Object.entries(Object.groupBy(refusals, (one) => one.operation)).map(([operation, own]) => ({
    operation_id: operation,
    times: own.length,
  }));

/** How many posts ended failed: the case's own, and any of the load's that took a refusal. */
export function endedFailed(found, refusals) {
  const failed = [...found, ...refusals].filter((one) => one.state === "failed");
  return new Set(failed.map((one) => one.operation)).size;
}

/** How many refused posts, the case's or the load's, have not ended. */
export const leftRefused = (refusals) =>
  new Set(refusals.filter((one) => !ENDED.has(one.state)).map((one) => one.operation)).size;

export function refusalsByChannel(refusals, planted) {
  const took = (own) => Object.fromEntries(timesRefused(own).map((one) => [one.operation_id, one.times]));
  return Object.entries(Object.groupBy(refusals, (one) => one.channel)).map(([channel, own]) => ({
    channel,
    count: own.length,
    last: new Date(latestOn(own, channel)).toISOString(),
    planted: took(own.filter((one) => planted.includes(one.operation))),
    load: took(own.filter((one) => !planted.includes(one.operation))),
  }));
}

/** What the network's own rate needs for the posts one channel holds, by its slowest limit. */
export function rateSeconds(found, rateLimits) {
  const held = Object.values(Object.groupBy(found, (one) => one.channel)).map((one) => one.length);
  return Math.max(0, ...held) * Math.max(...rateLimits.map((one) => one.windowSeconds / one.max));
}

/** Each post that was not published, with how often the case saw it refused and when it is next to be tried. */
export const unpublished = (found, refusals) =>
  found
    .filter((one) => one.state !== "published")
    .map((one) => ({
      state: one.state,
      refusals: refusals.find((told) => told.operation_id === one.operation)?.times ?? 0,
      next: one.next,
    }));

/**
 * Whether nothing more can be seen: every post not ended, the case's or a refused one, is past the limit from the later
 * of its due time and the latest refusal on its channel.
 */
export function refusalWaitOver({ found, refusals, now, limitSeconds }) {
  return [...found, ...refusals]
    .filter((one) => !ENDED.has(one.state))
    .every((one) => {
      const from = Math.max(one.due ?? 0, latestOn(refusals, one.channel));
      return now > from + (limitSeconds + PAST_LIMIT_SECONDS) * 1000;
    });
}

// Each channel's rate counts everything in its line, the load's posts too.
async function lineRates(world, made, since) {
  const channels = [...new Set(made.map((one) => one.channel))];
  const line = await rows(world, LINE_SQL, [channels, since]);
  const rateOf = rateOfLine(line, made, manifestOf("discord").rateLimits);
  return { channels, rateOf, most: Math.max(0, ...channels.map((channel) => rateOf(channel))) };
}

// The latest refusal and the line both move while posts are still going out, so they are read anew each second.
async function afterRefusals(world, posts, made, { since, worse }) {
  const stop = Date.now() + MOST_WAIT_F2 * 1000;
  for (;;) {
    const found = await publications(world, posts);
    const { channels, rateOf, most } = await lineRates(world, made, since);
    const refusals = await rows(world, REFUSALS_SQL, [channels, worse]);
    const limitSeconds = REFUSAL_SECONDS + most;
    const over = refusalWaitOver({ found, refusals, now: await dbNow(world), limitSeconds });
    if (over || Date.now() >= stop) return { found, refusals, rateOf };
    await world.sleep(1000);
  }
}

// Gives ten channels' first posts the four refusals, whoever's posts they are, and answers which got them. The worker is
// claiming these same posts, so they are locked for the planting, and one it took first is left out.
export async function wear(world, made) {
  const channels = [...new Set(made.map((one) => one.channel))];
  await world.client.query("BEGIN");
  try {
    const chosen = standingFirst(await rows(world, UNTRIED_SQL, [channels])).slice(0, WORN_F2);
    const locked = new Set((await rows(world, LOCK_UNTRIED_SQL, [chosen])).map((one) => one.id));
    const worn = chosen.filter((one) => locked.has(one));
    if (worn.length > 0) for (const sql of WEAR_SQL) await world.client.query(sql, [worn]);
    await world.client.query("COMMIT");
    return worn;
  } catch (error) {
    await world.client.query("ROLLBACK");
    throw error;
  }
}

function refusalFigures({ found, refusals }, worn, rateOf) {
  const times = timesRefused(refusals);
  const posts = {
    asked: POSTS_F2,
    published: published(found).length,
    failed: endedFailed(found, refusals),
    left: leftRefused(refusals),
    ...sinceOwnRefusal(found, refusals, rateOf),
    unpublished: unpublished(found, times),
  };
  return {
    posts,
    plantedRefusedAgain: times.filter((one) => worn.includes(one.operation_id)).length,
    mostRefusals: Math.max(0, ...times.map((one) => one.times)),
    refusalsByChannel: refusalsByChannel(
      refusals,
      found.map((one) => one.operation),
    ),
  };
}

async function longRefusal(world, evidence) {
  const since = await nowSql(world);
  const posts = await plantDue(world, onLoad(world, 20, POSTS_F2 / 20), 60, 10);
  const made = await until(
    world,
    async () => {
      const found = await publications(world, posts);
      return found.length >= posts.length && found;
    },
    "the admission of the posts",
    50,
  );
  const worn = await wear(world, made);
  const worse = await nowSql(world);
  await refusing(world, REFUSING_SECONDS);
  const seen = await afterRefusals(world, posts, made, { since, worse });
  Object.assign(evidence, refusalFigures(seen, worn, seen.rateOf));
  const channels = world.targets.map((one) => one.channel);
  Object.assign(evidence, await sendsOver(world, channels, since, "discord"));
  const worst = worstSinceRefusal(seen.found, seen.refusals, seen.rateOf);
  return (run) => recordRefusals(run, world, { network: "discord", since, worst });
}

// ---------------------------------------------------------------------------------------------------------------------
// F3: the worker is killed each time it uploads the marked post's image.

const KILLS = 3;
const OTHERS_F3 = 20;
// The publish lease of Bluesky, and the longest wait after a lost claim.
const ARRIVAL_SECONDS = 120 + 60 + 60;
const UPLOAD_IMAGE = { host: "pds.example", method: "POST", path: "/xrpc/com.atproto.repo.uploadBlob" };
const THUMB_SQL = `SELECT 1 FROM app.media_derivatives
  WHERE media_id = $1 AND profile = 'thumb' AND state = 'ready'`;
const CLAIMS_SQL = `SELECT count(*)::int AS count FROM public.perf_writes
  WHERE operation_id = $1 AND kind = 'operations' AND state = 'claimed' AND at > $2`;

// A small picture registered, sent and completed, as a client does it; the id of its medium.
async function uploadImage(world, base) {
  const image = noisePng(64);
  const sha256 = createHash("sha256").update(image).digest("hex");
  const declared = { file_name: "case.png", mime: "image/png", byte_size: image.length };
  const media = await posted(world, `${base}/media`, { ...declared, sha256 });
  const url = new URL(media.url, APP_URL);
  const put = await exchange(world, {
    method: "PUT",
    path: `${url.pathname}${url.search}`,
    headers: { ...webOf(world), "content-type": "application/octet-stream" },
    body: image,
  });
  if (put.status !== 200) throw new Error(`the upload answered ${put.status}`);
  await posted(world, `${base}/media/${media.id}/complete`);
  return media.id;
}

const thumbReady = async (world, id) => (await rows(world, THUMB_SQL, [id])).length > 0;
const heldAt = async (world, network) => (await world.control({ do: "state" }))[network].held;

async function markedImagePost(world) {
  const { workspace } = await world.newWorkspace("stress lost worker", NUMBERS.F3);
  const channel = await connectBluesky(world, workspace);
  const base = `/api/v1/workspaces/${workspace}`;
  const media = await uploadImage(world, base);
  await until(world, () => thumbReady(world, media), "a thumbnail", 120);
  const variant = { channel_id: channel, locale: null, post_type: "image", text: "marked", parts: [] };
  const use = { media_id: media, alt_text: null, crop: null };
  const made = await posted(world, `${base}/posts`, {
    draft: { variants: [{ ...variant, settings: {}, media: [use] }] },
  });
  return { base, post: made.id, version_id: made.version_id };
}

// Kills the worker each time the marked upload arrives, and counts the new starts that followed one.
async function killedAtUpload(world, others) {
  let starts = 0;
  for (let kill = 1; kill <= KILLS; kill += 1) {
    const arrived = await until(
      world,
      async () => (await heldAt(world, "bluesky")) >= kill,
      "the marked upload",
      ARRIVAL_SECONDS,
    ).catch(() => false);
    if (!arrived) return starts;
    if (kill === 1) others.push(...(await plantDue(world, onLoad(world, OTHERS_F3), 5, 10)));
    const [worker] = containers(world, "worker");
    const before = startedAt(world, worker);
    world.docker("kill", worker);
    world.docker("start", worker);
    starts += startedAt(world, worker) === before ? 0 : 1;
  }
  return starts;
}

async function endsItsWorker(world, evidence) {
  const made = await markedImagePost(world);
  const others = [];
  await world.control({ do: "hold", rule: UPLOAD_IMAGE });
  try {
    await publishRead(world, `${made.base}/posts`, { id: made.post, version_id: made.version_id });
    evidence.startsAfterUpload = await killedAtUpload(world, others);
    const killed = await nowSql(world);
    await world.sleep(ARRIVAL_SECONDS * 1000);
    const [marked] = await publications(world, [made.post]);
    const claims = (await rows(world, CLAIMS_SQL, [marked.operation, killed]))[0].count;
    evidence.marked = { state: marked.state, reason: marked.reason, claimedAfter: claims };
  } finally {
    await world.control({ do: "hold", rule: null });
  }
  const found = await ended(world, others, 120);
  evidence.others = {
    asked: OTHERS_F3,
    published: published(found).length,
    twice: await receivedTwice(world, found),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// F4: a transaction left open, then the partitions a dump would keep from being made.

const OPEN_SECONDS = 180;
const UPLOADS_F4 = 5;
const POSTS_F4 = 30;
const XID_SQL = "SELECT 1 FROM pg_stat_activity WHERE backend_xid::text = $1";
const LEAVES_SQL = `SELECT format('app.%I', split_part(k.table_name, '.', 2) || '_' || to_char(
      date_trunc(k.partition_unit, clock_timestamp() AT TIME ZONE 'UTC')
        + n * CASE k.partition_unit WHEN 'day' THEN interval '1 day' ELSE interval '1 month' END,
      CASE k.partition_unit WHEN 'day' THEN 'YYYYMMDD' ELSE 'YYYY_MM' END)) AS leaf
  FROM app.retention_classes k, generate_series(1, 3) AS n WHERE k.kind = 'partition'`;
const PARENTS_SQL = "SELECT table_name FROM app.retention_classes WHERE kind = 'partition'";
const EXISTING_SQL = "SELECT leaf FROM unnest($1::text[]) AS leaf WHERE to_regclass(leaf) IS NOT NULL";
const JOB_SQL = `INSERT INTO pgboss.job (name, data, retry_limit, expire_seconds, policy)
  SELECT name, '{}'::jsonb, retry_limit, expire_seconds, policy FROM pgboss.queue WHERE name = 'ensure_partitions'`;

async function lagShown(world) {
  const answer = await exchange(world, {
    path: "/statusz",
    headers: { authorization: `Bearer ${STATUS_TOKEN}` },
  });
  return answer.text.includes('"outbox_lag"');
}

// Uploads and posts go on while the transaction is open; whether the status page ever showed the lag.
async function underOpenTransaction(world, evidence, xid, uploads, posts) {
  const base = `/api/v1/workspaces/${world.targets[1].workspace}`;
  posts.push(...(await plantDue(world, onLoad(world, 10, POSTS_F4 / 10), 10, 150)));
  const stop = Date.now() + OPEN_SECONDS * 1000;
  while (Date.now() < stop) {
    if (uploads.length < UPLOADS_F4) uploads.push({ id: await uploadImage(world, base) });
    evidence.xidListed ||= (await rows(world, XID_SQL, [xid])).length > 0;
    evidence.lagShown ||= await lagShown(world);
    await world.sleep(10_000);
  }
}

async function readyAfter(world, uploads, end) {
  const stop = Date.now() + 120_000;
  let waiting = [...uploads];
  while (waiting.length > 0 && Date.now() < stop) {
    for (const one of waiting) if (await thumbReady(world, one.id)) one.seconds = (Date.now() - end) / 1000;
    waiting = waiting.filter((one) => one.seconds === undefined);
    await world.sleep(1000);
  }
  const ready = uploads.filter((one) => one.seconds !== undefined);
  return {
    asked: UPLOADS_F4,
    ready: ready.length,
    latestSecondsAfter: Math.max(0, ...ready.map((one) => one.seconds)),
  };
}

const existing = async (world, leaves) => (await rows(world, EXISTING_SQL, [leaves])).map((one) => one.leaf);

async function underDumpLock(world, evidence) {
  const leaves = await existing(
    world,
    (await rows(world, LEAVES_SQL)).map((one) => one.leaf),
  );
  const parents = (await rows(world, PARENTS_SQL)).map((one) => one.table_name);
  const session = await world.connect();
  try {
    for (const leaf of leaves) await world.client.query(`DROP TABLE ${leaf}`);
    await session.query("BEGIN");
    await session.query(`LOCK TABLE ${parents.join(", ")} IN ACCESS SHARE MODE`);
    await world.client.query(JOB_SQL);
    await world.sleep(30_000);
    evidence.lockLogged = lockRefused(world.logsOfBoth(containers(world, "worker")[0]));
  } finally {
    await session.end();
    await world.client.query(JOB_SQL);
    const made = await until(
      world,
      async () => (await existing(world, leaves)).length >= leaves.length,
      "the partitions",
      60,
    ).catch(() => false);
    evidence.partitions = { dropped: leaves.length, made: (await existing(world, leaves)).length };
    // The case leaves the stack as it found it, whether the job made them or not.
    if (!made) await world.client.query("SELECT app.ensure_partitions()");
  }
}

async function leftOpen(world, evidence) {
  Object.assign(evidence, { xidListed: false, lagShown: false });
  const uploads = [];
  const posts = [];
  const session = await world.connect();
  let end;
  try {
    await session.query("BEGIN");
    const [{ xid }] = (await session.query("SELECT pg_current_xact_id()::text AS xid")).rows;
    await underOpenTransaction(world, evidence, xid, uploads, posts);
  } finally {
    await session.end();
    end = Date.now();
  }
  evidence.uploads = await readyAfter(world, uploads, end);
  evidence.posts = summed(POSTS_F4, await ended(world, posts, 90));
  await underDumpLock(world, evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// F5: a receiver that accepts and never answers, beside one that does.

const ENDPOINTS_F5 = 10;
const EVENTS_F5 = 200;
const SIGNED_F5 = 20;
// One person makes them all, the signed workspace's too: a person's calls are limited to 20 a second.
const CREATES_A_SECOND = 18;

const logged = (world, service) =>
  world
    .logsOf(containers(world, service)[0])
    .split("\n")
    .flatMap((line) => {
      const [, json] = /^\S+ (\{.*\})\s*$/.exec(line) ?? [];
      return json ? [JSON.parse(json)] : [];
    });

const openPeak = (world) => Math.max(0, ...logged(world, "silent").map((one) => one.open));

export const events = async (world, targets) => {
  const made = await atRate(world, {
    perSecond: CREATES_A_SECOND,
    seconds: (targets.length * EVENTS_F5) / CREATES_A_SECOND,
    send: (at) => draft(world, targets[at % targets.length]),
  });
  return tally(made);
};

async function receiversWorld(world) {
  let number = NUMBERS.F5;
  const workspace = () => world.newWorkspace(`stress receivers ${number}`, number++);
  const one = await workspace();
  const many = [];
  while (many.length < ENDPOINTS_F5) many.push(await workspace());
  const signed = await workspace();
  const made = [];
  const hanging = [...Array(ENDPOINTS_F5).fill(one), ...many];
  for (const [at, target] of hanging.entries()) {
    const url = `https://silent.test/${at}`;
    made.push({ target, id: (await endpoint(world, target.workspace, url)).id });
  }
  const receiver = await endpoint(world, signed.workspace, "https://hooks.test/in");
  made.push({ target: signed, id: receiver.id });
  return { one, many, signed, made, secret: receiver.secret };
}

// The signed workspace's events, one every few seconds, each with the time it was asked for.
async function signedEvents(world, target) {
  const sent = [];
  while (sent.length < SIGNED_F5) {
    const at = Date.now();
    sent.push({ at, post: await draft(world, target) });
    await world.sleep(4000);
  }
  return sent;
}

function arrivals(world, sent, secret) {
  const deliveries = logged(world, "receiver");
  const seconds = sent.flatMap(({ at, post }) => {
    const first = deliveries.find((one) => post && one.body.includes(post));
    return first ? [(first.at - at) / 1000] : [];
  });
  return {
    asked: SIGNED_F5,
    received: seconds.length,
    unsigned: deliveries.filter((one) => !signedBy(secret, one)).length,
    latestSeconds: Math.max(0, ...seconds),
  };
}

async function hangingReceiver(world, evidence) {
  const made = await receiversWorld(world);
  try {
    const first = await events(world, [made.one]);
    await world.sleep(30_000);
    const one = openPeak(world);
    const [sent, rest] = await Promise.all([signedEvents(world, made.signed), events(world, made.many)]);
    evidence.events = { asked: first.asked + rest.asked, made: first.made + rest.made };
    await world.sleep(60_000);
    evidence.sockets = { one, many: openPeak(world) };
    evidence.signed = arrivals(world, sent, made.secret);
  } finally {
    for (const { target, id } of made.made) await removeEndpoint(world, target.workspace, id);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// F6: many posts due in the same minute on one webhook and on one chat.

const LINES = [
  { network: "discord", org: 0, posts: 60 },
  { network: "telegram", org: 1, posts: 30 },
];
const OTHERS_F6 = 5;
const WAITING_SQL = `SELECT v.channel_id AS channel, count(*)::int AS count FROM app.operations o
  JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
  WHERE v.channel_id = ANY ($1::uuid[]) AND o.kind = 'publish' AND o.due_at <= clock_timestamp()
    AND o.state IN ('pending', 'claimed', 'retry_wait') GROUP BY 1`;

const lineOf = (world, one) => world.leak[one.org].target;

async function lineResult(world, line, found, since) {
  const manifest = manifestOf(line.network);
  const slowest = Math.max(...manifest.rateLimits.map((one) => one.windowSeconds / one.max));
  const out = published(found);
  const first = Math.min(...found.map((one) => one.due));
  // One worker: what can be in its hands at once is the network's concurrency.
  const history = await lineHistory(world, out);
  const ahead = outOfOrder(history, manifest.concurrency);
  const passed = ahead === 0 ? [] : passedRows(history, manifest.concurrency);
  return {
    ...lineDelays(history),
    name: line.network,
    asked: line.posts,
    published: out.length,
    missed: found.filter((one) => one.state === "missed").length,
    outOfOrder: ahead,
    passed,
    ...(await sendsOver(world, [lineOf(world, line).channel], since, line.network)),
    lastSeconds: (Math.max(...out.map((one) => one.at)) - first) / 1000,
    limitSeconds: line.posts * slowest,
  };
}

/**
 * The posts of each line, all due within five seconds so that a line forms faster than its network takes it, and those
 * of the other channels ten seconds after the lines begin.
 */
export async function plantLines(world, plant = plantDue) {
  const lines = [];
  for (const line of LINES) {
    const target = { ...lineOf(world, line), count: line.posts };
    lines.push({ ...line, ids: await plant(world, [target], 20, 5), seenWaiting: 0 });
  }
  return { lines, others: await plant(world, onLoad(world, OTHERS_F6), 30) };
}

async function postsInLine(world, evidence) {
  const since = await nowSql(world);
  const { lines, others } = await plantLines(world);
  const channels = lines.map((line) => lineOf(world, line).channel);
  const all = [...lines.flatMap((line) => line.ids), ...others];
  const found = await ended(world, all, 240, async () => {
    for (const { channel, count } of await rows(world, WAITING_SQL, [channels])) {
      const line = lines[channels.indexOf(channel)];
      line.seenWaiting = Math.max(line.seenWaiting, count);
    }
  });
  evidence.lines = [];
  for (const line of lines) {
    const own = found.filter((one) => line.ids.includes(one.post));
    const result = await lineResult(world, line, own, since);
    evidence.lines.push({ ...result, seenWaiting: line.seenWaiting });
  }
  const rest = found.filter((one) => others.includes(one.post));
  evidence.others = summed(OTHERS_F6, rest);
}

// ---------------------------------------------------------------------------------------------------------------------
// F7: one commit held for a long time, and posts of other channels due meanwhile.

const OTHERS_F7 = 20;
const HOLD_F7_SECONDS = 90;

async function oneHeldCommit(world, evidence) {
  const [leak] = world.leak;
  await world.control({ do: "hold", rule: leak.commits });
  try {
    const marked = await plantDue(world, [{ ...leak.target, count: 1 }], 5);
    await until(world, async () => (await heldAt(world, "discord")) > 0, "the held commit", 60);
    const began = Date.now();
    const others = await plantDue(world, onLoad(world, OTHERS_F7), 10);
    const found = await ended(world, others, HOLD_F7_SECONDS - 10);
    evidence.others = summed(OTHERS_F7, found);
    evidence.held = (await heldAt(world, "discord")) > 0;
    await world.sleep(Math.max(0, HOLD_F7_SECONDS * 1000 - (Date.now() - began)));
    await world.control({ do: "hold", rule: null });
    await ended(world, marked, 120);
  } finally {
    await world.control({ do: "hold", rule: null });
  }
}

export const lostNamePhase = (run, world) => faultCase(run, world, "F1", lostName);
export const longRefusalPhase = (run, world) => faultCase(run, world, "F2", longRefusal);
export const endsWorkerPhase = (run, world) => faultCase(run, world, "F3", endsItsWorker);
export const openTransactionPhase = (run, world) => faultCase(run, world, "F4", leftOpen);
export const hangingReceiverPhase = (run, world) => faultCase(run, world, "F5", hangingReceiver);
export const lineOrderPhase = (run, world) => faultCase(run, world, "F6", postsInLine);
export const heldCommitPhase = (run, world) => faultCase(run, world, "F7", oneHeldCommit);
