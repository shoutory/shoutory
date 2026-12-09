// Many open event streams: how late an event arrives, and what the app uses, with 100, 500 and 1,000 streams open. The hub
// refuses a sixth stream of one person in one workspace, an eleventh of one person and a 1,001st of the process, so the
// streams belong to 200 people with five each, and a 201st person's single stream is the one the process cap must refuse.
// Two limits of what is measured: the server checks every open stream again each 15 s, and the lag includes this process's
// own event loop, which carries all the streams.
import { seedOne } from "../all-clients-seed.mjs";
import { APP_URL, call, session, summary } from "../baseline/api-latency.mjs";
import { eventAfter, openStream, plantSql, reschedule } from "../calendar-kit.mjs";
import { signInRequest } from "./k6/sign-in.js";
import { failedRow } from "./phases.mjs";
import { passwordHash, signInSeed } from "./seed.mjs";
import { memoryOf } from "./soak.mjs";
import { plantTarget } from "./web-large.mjs";

export const PER_USER_STREAMS = 5;
export const ALL_STEPS = [100, 500, 1000];
const USERS = 200;
const PER_WORKSPACE = 20;
const WORKSPACES = USERS / PER_WORKSPACE;
const MOVES_PER_STEP = 20;
const LAG_LIMIT_MS = 2000;
const OPEN_AT_A_TIME = 25;
const PASSWORD = "load-streams-password-1";

/** The people: 20 in each of 10 workspaces, and one more in the first, whose single stream is the 1,001st. */
export const spreadUsers = () =>
  Array.from({ length: USERS + 1 }, (_, user) => ({
    user,
    workspace: user === USERS ? 0 : Math.floor(user / PER_WORKSPACE),
  }));

/** Who opens how many streams for `total` open streams: the first `total / 5` people, five each. */
export const planStreams = (total) =>
  spreadUsers()
    .slice(0, Math.ceil(total / PER_USER_STREAMS))
    .map((one) => ({ ...one, streams: PER_USER_STREAMS }));

const stepRows = (one) => {
  if (one.notRun)
    return [{ name: `streams event lag p95, ${one.asked} open`, value: null, notRun: one.notRun }];
  const p95 = one.lag?.p95 ?? null;
  return [
    {
      name: `streams opened, ${one.asked} asked`,
      value: one.opened,
      limit: one.asked,
      unit: "streams",
      pass: one.opened === one.asked,
    },
    {
      name: `streams event lag p95, ${one.asked} open`,
      value: p95,
      limit: LAG_LIMIT_MS,
      unit: "ms",
      pass: typeof p95 === "number" && p95 <= LAG_LIMIT_MS && (one.misses ?? 0) === 0,
      ...(one.misses ? { note: `${one.misses} events did not arrive` } : {}),
    },
  ];
};

/** A row for each step, for the 1,001st stream, and a not-run row with its reason for what did not run. */
export function streamRows({ steps, overflow }) {
  return [
    ...steps.flatMap(stepRows),
    overflow.notRun
      ? { name: "streams 1,001st refused", value: null, notRun: overflow.notRun }
      : {
          name: "streams 1,001st refused",
          value: overflow.status ?? null,
          limit: 429,
          unit: "status",
          pass: overflow.status === 429,
        },
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// The stack side: the workspaces with their posts and the 201 people, made once in the setup.

async function founderWorkspaces(world) {
  const organization = (await call("POST", "/api/v1/organizations", { name: "streams org", type: "agency" }))
    .json.data;
  const workspaces = [];
  for (let at = 0; at < WORKSPACES; at += 1) {
    world.refill();
    const made = await call("POST", "/api/v1/workspaces", {
      organization_id: organization.id,
      name: `streams ${at}`,
      default_tz: "UTC",
    });
    workspaces.push(made.json.data.id);
  }
  return workspaces;
}

// Each workspace gets its channels from the seed (no posts, and no approval policy, which would cover the posts and make
// each move ask for a confirmation and go back to review) and 20 planted scheduled posts for each step, due outside any
// range a page shows, so a move is a change the stream must carry.
async function plantMoves(client, workspace, posts) {
  await client.query(seedOne(workspace, 0, { policy: false }));
  const { rows } = await client.query(
    `SELECT m.user_id AS author,
       (SELECT id FROM app.channels WHERE workspace_id = $1 AND connection_state = 'connected' AND health = 'ok' LIMIT 1) AS channel
     FROM app.workspace_members AS m
     JOIN app.roles AS r ON r.id = m.role_id AND r.workspace_id IS NULL AND r.key = 'owner'
     WHERE m.workspace_id = $1 LIMIT 1`,
    [workspace],
  );
  await client.query(
    plantSql({ workspace, ...plantTarget(rows, workspace), count: posts, from: 3, to: 10, labels: 0 }),
  );
}

/** The workspaces, their posts to move, and the 201 viewers who may only read posts (the least role that opens the stream). */
export async function seedStreamWorld(world, steps) {
  const workspaces = await founderWorkspaces(world);
  for (const workspace of workspaces) await plantMoves(world.client, workspace, MOVES_PER_STEP * steps);
  const people = spreadUsers();
  const emails = people.map((one) => `load-streams-${one.user}@e2e.test`);
  await world.client.query(signInSeed(emails, await passwordHash(PASSWORD)));
  await world.client.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     SELECT w.id, u.id, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer')
     FROM unnest($1::text[], $2::int[]) AS p(email, ws)
     JOIN auth."user" AS u ON u.email = p.email
     JOIN unnest($3::uuid[]) WITH ORDINALITY AS w(id, n) ON w.n = p.ws + 1`,
    [emails, people.map((one) => one.workspace), workspaces],
  );
  const targets = new Map();
  for (const workspace of workspaces) targets.set(workspace, await moveTargets(world.client, workspace));
  return { workspaces, emails, targets };
}

// The posts to move, in the order of their due time at the start: a move changes the time, so they are read once.
async function moveTargets(client, workspace) {
  const { rows } = await client.query(
    `SELECT p.id AS post, v.id AS variant, to_char(v.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS due
     FROM app.post_variants v JOIN app.posts p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
     WHERE v.workspace_id = $1 AND v.due_at < now() + interval '11 days' ORDER BY v.due_at`,
    [workspace],
  );
  return rows;
}

// ---------------------------------------------------------------------------------------------------------------------
// The phase.

async function cookieOf(origin, emails, user) {
  const one = signInRequest(user, { emails, password: PASSWORD });
  const answer = await fetch(`${APP_URL}/api/auth/sign-in/email`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      "x-shoutory-client": "web",
      "x-forwarded-for": one.forwardedFor,
    },
    body: one.body,
    signal: AbortSignal.timeout(30_000),
  });
  if (answer.status !== 200) throw new Error(`the sign-in of person ${user} answered ${answer.status}`);
  return answer.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

const mebibytes = (bytes) => (bytes === null ? null : Math.round((bytes / 2 ** 20) * 10) / 10);

// Every open stream of one workspace is asked for each moved post's event: a lag is the time from the start of the move.
async function movesOf(workspace, held, targets, cookie) {
  const lags = [];
  let misses = 0;
  for (const target of targets) {
    const { started } = await reschedule(workspace, target, cookie);
    for (const stream of held) {
      const at = await eventAfter(stream, target.variant);
      if (at === null) misses += 1;
      else lags.push(at - started);
    }
  }
  return { lags, misses };
}

// Opens `streams` streams for each person, a few at a time. A stream that does not open is counted by the caller from the
// totals, and the first reason is kept.
async function openFor(entries, cookies, workspaces, held) {
  let failure = null;
  const jobs = entries.flatMap((one) => Array.from({ length: one.streams }, () => one));
  for (let at = 0; at < jobs.length; at += OPEN_AT_A_TIME) {
    await Promise.all(
      jobs.slice(at, at + OPEN_AT_A_TIME).map(async (one) => {
        const workspace = workspaces[one.workspace];
        try {
          const stream = await openStream(workspace, cookies.get(one.user));
          held.get(workspace).push(stream);
        } catch (error) {
          failure ??= String(error.message).slice(0, 200);
        }
      }),
    );
  }
  return failure;
}

// The 201st person's single stream is the 1,001st of the process: the answer is the status the hub gave it.
async function overflowStatus(origin, { emails, workspaces }) {
  const cookie = await cookieOf(origin, emails, USERS);
  try {
    (await openStream(workspaces[0], cookie)).close();
    return { status: 200 };
  } catch (error) {
    return { status: error.status ?? null, error: String(error.message).slice(0, 200) };
  }
}

async function oneStep(world, state, total, at) {
  const { workspaces, emails, targets } = world.streamWorld;
  const plan = planStreams(total).filter((one) => !state.cookies.has(one.user));
  for (const one of plan) state.cookies.set(one.user, await cookieOf(state.origin, emails, one.user));
  const before = memoryOf(world.app);
  const failure = await openFor(plan, state.cookies, workspaces, state.held);
  const lags = [];
  let misses = 0;
  for (const [workspace, open] of state.held) {
    if (open.length === 0) continue;
    const made = await movesOf(
      workspace,
      open,
      targets.get(workspace).slice(at * MOVES_PER_STEP, (at + 1) * MOVES_PER_STEP),
      session.cookies,
    );
    lags.push(...made.lags);
    misses += made.misses;
  }
  return {
    asked: total,
    opened: [...state.held.values()].reduce((sum, list) => sum + list.length, 0),
    lag: summary(lags),
    misses,
    failure,
    appMiBBefore: mebibytes(before),
    appMiBAfter: mebibytes(memoryOf(world.app)),
  };
}

/**
 * Opens the streams of each of `steps` on top of those of the step before, moves 20 posts in every workspace that holds
 * streams and times each event on each stream; a step not in `steps` is a not-run row with `notRunReason`. After the last
 * step the 201st person's stream asks for the 1,001st.
 */
export async function streamsPhase(run, world, { origin, steps, notRunReason }) {
  const state = {
    origin,
    cookies: new Map(),
    held: new Map(world.streamWorld.workspaces.map((id) => [id, []])),
  };
  const results = [];
  let overflow = { notRun: notRunReason };
  let failure = null;
  try {
    for (const [at, total] of ALL_STEPS.entries()) {
      if (!steps.includes(total)) results.push({ asked: total, notRun: notRunReason });
      else results.push(await oneStep(world, state, total, at));
    }
    if (steps.includes(ALL_STEPS.at(-1))) overflow = await overflowStatus(origin, world.streamWorld);
  } catch (error) {
    failure = error;
    overflow = { notRun: "the phase failed before it" };
    throw error;
  } finally {
    for (const list of state.held.values()) for (const stream of list) stream.close();
    // What was measured before a throw is kept: the steps reached, and a failed row for the rest.
    run.write("streams.json", { steps: results, overflow, ...(failure ? { failed: failure.message } : {}) });
    run.rows.push(...streamRows({ steps: results, overflow }));
    if (failure) run.rows.push(failedRow("streams", failure.message));
  }
}
