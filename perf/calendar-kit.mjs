// What `perf/calendar.mjs` and the measure run share: the statements that plant scheduled posts, and one session's event
// stream with the move of a post whose event is timed. The session is the caller's, as its cookie header.
import { randomUUID } from "node:crypto";
import { APP_URL, call } from "./baseline/api-latency.mjs";

export const DAY_MS = 86_400_000;
const EVENT_WAIT_MS = 10_000;
const STREAM_OPEN_MS = 30_000;
const BASE = (workspace) => `/api/v1/workspaces/${workspace}`;

// At commit each planted post is checked against every outbox row of its own transaction, so a statement's size is capped.
export const PLANT_BATCH = 1000;

const labelsSql = (workspace, tag, labels) => `
INSERT INTO app.labels (workspace_id, name, colour)
SELECT '${workspace}', 'perf label ${tag} ' || s, 'blue' FROM generate_series(1, ${labels}) AS s`;

// A marked post's text is its own marker, so what a network received can be traced to it.
const textOf = (marked) => (marked ? "'m-' || version_id" : "'Calendar load post ' || n");

// What the worker reads when the post falls due: the draft and, for the network, the resolved text of its one channel.
const snapshotOf = (channel, text) => {
  const variant = `'channel_id', '${channel}', 'locale', NULL, 'text', ${text}`;
  return `jsonb_build_object(
      'draft', jsonb_build_object('variants',
        jsonb_build_array(jsonb_build_object(${variant}, 'media', '[]'::jsonb))),
      'resolved', jsonb_build_object('variants',
        jsonb_build_array(jsonb_build_object(${variant}, 'settings', '{}'::jsonb))))`;
};

const postsSql = ({ workspace, channel, author, count, from, to, marked }, tag, first, last) => `
WITH g AS (
  SELECT n, uuidv7() AS post_id, uuidv7() AS version_id,
    date_trunc('minute', now()) + (${from} * interval '1 day') + (n * ((${to} - ${from}) * interval '1 day') / ${count}) AS due
  FROM generate_series(${first}, ${last}) AS n),
l AS (
  SELECT id FROM app.labels WHERE workspace_id = '${workspace}' AND name LIKE 'perf label ${tag} %'),
p AS (
  INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status, current_version_id, first_due_at, targets_total)
  SELECT post_id, '${workspace}', 'user', '${author}', 'scheduled', version_id, due, 1 FROM g RETURNING id),
v AS (
  INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
  SELECT version_id, '${workspace}', post_id, 1, 'scheduled',
    ${snapshotOf(channel, textOf(marked))},
    sha256(convert_to('calendar load ' || post_id::text, 'UTF8')), '${author}' FROM g RETURNING id),
w AS (
  INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz, "text",
    frozen_version_id)
  SELECT '${workspace}', post_id, '${channel}', 'scheduled', due, due AT TIME ZONE 'UTC', 'UTC',
    ${textOf(marked)}, version_id FROM g RETURNING id)
INSERT INTO app.post_labels (workspace_id, post_id, label_id)
SELECT '${workspace}', g.post_id, l.id FROM g CROSS JOIN l`;

/**
 * The statements that plant `count` scheduled posts, each with a version that holds its text, a target and the `labels`
 * labels of this planting, due `from` to `to` days ahead. No operation exists for any of them, as for a post the admission
 * has not reached. Each statement is its own transaction.
 */
export function plantStatements(plant) {
  const tag = randomUUID().slice(0, 8);
  const statements = plant.labels > 0 ? [labelsSql(plant.workspace, tag, plant.labels)] : [];
  for (let first = 1; first <= plant.count; first += PLANT_BATCH)
    statements.push(postsSql(plant, tag, first, Math.min(plant.count, first + PLANT_BATCH - 1)));
  return statements;
}

// The stream is read with `fetch` and the lines of the event stream are parsed here: a blank line ends an event.
export async function openStream(workspace, cookie) {
  const controller = new AbortController();
  const arrived = new Map();
  const state = { events: 0, resets: 0, ended: false, error: null };
  const opening = fetch(`${APP_URL}${BASE(workspace)}/events`, {
    headers: { cookie, accept: "text/event-stream", "X-Shoutory-Client": "web" },
    signal: controller.signal,
  });
  const timer = setTimeout(() => controller.abort(), STREAM_OPEN_MS);
  const answer = await opening;
  clearTimeout(timer);
  if (!answer.ok)
    throw Object.assign(new Error(`the stream answered ${answer.status}`), { status: answer.status });
  const onBlock = (block) => {
    const lines = block.split(/\r?\n/);
    const name = lines
      .find((line) => line.startsWith("event:"))
      ?.slice(6)
      .trim();
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (name === "reset") state.resets += 1;
    if (name !== "post.state_changed") return;
    state.events += 1;
    arrived.set(JSON.parse(data).variant_id, performance.now());
  };
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of answer.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? "";
        for (const block of blocks) onBlock(block);
      }
    } catch (error) {
      state.error = error.name;
    }
    state.ended = true;
  })();
  return { arrived, state, close: () => controller.abort() };
}

/** The time the stream saw the event of `variant`, on the clock of `performance.now()`, or null when none came in 10 s. */
export async function eventAfter(stream, variant) {
  const until = performance.now() + EVENT_WAIT_MS;
  while (performance.now() < until) {
    const at = stream.arrived.get(variant);
    if (at !== undefined) return at;
    await new Promise((done) => setTimeout(done, 1));
  }
  return null;
}

// Moves one post one day further ahead, to the same time of day; the time it expected is the one it was planted with.
// Answers the response time and the moment the request started, for the caller to time the events against.
export async function reschedule(workspace, target, cookie) {
  const due = new Date(target.due);
  const next = new Date(due.getTime() + DAY_MS);
  const body = {
    variant_id: target.variant,
    local_due: next.toISOString().slice(0, 16),
    due_tz: "UTC",
    expected_due_at: due.toISOString(),
  };
  const started = performance.now();
  const { ms } = await call("POST", `${BASE(workspace)}/posts/${target.post}/reschedule`, body, cookie, {
    "idempotency-key": randomUUID(),
  });
  return { response: ms, started };
}

export async function move(workspace, stream, target, cookie) {
  const { response, started } = await reschedule(workspace, target, cookie);
  const at = await eventAfter(stream, target.variant);
  return { response, lag: at === null ? null : at - started };
}
