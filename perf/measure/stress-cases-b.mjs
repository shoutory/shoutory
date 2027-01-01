// The stress cases of the run with a fault proxy between the app and what it depends on. Each one only observes: what it
// concludes is in `stress.mjs`, and what it saw is written to a file before that, however far the case got.
import { randomUUID } from "node:crypto";
import {
  AFTER_FAULT_SECONDS,
  APIS,
  aftermath,
  apiOf,
  awaitedLater,
  balancer,
  commitSenders,
  concluded,
  containers,
  dbNow,
  draftOf,
  heldCommit,
  IN_FLIGHT_SECONDS,
  inNode,
  OPEN_OVER_A_MINUTE,
  observing,
  onLoadClock,
  postsPath,
  publishing,
  REACH_SECONDS,
  request,
  rows,
  STEADY_MS,
  startOf,
  underLoad,
  until,
  workerLogs,
  workersOf,
} from "./stress-world.mjs";
import { ledgerVerdicts } from "./trouble.mjs";

// How long a network fault lasts once the held commit is let go, and how long its attempt may take to end: the lease, then
// a sweep.
const NETWORK_FAULT_MS = 20_000;
const SETTLE_SECONDS = 270;
// More posts than the workers can send at once, so every sender ends up holding one.
const KILL_POSTS = 20;
const EVERY_COMMIT = { host: "discord.com", method: "POST", path: "/api/webhooks/" };
const NETWORK_FAULTS = [
  { fault: "reset_peer", link: "app-provider", toxic: { type: "reset_peer", attributes: { timeout: 0 } } },
  { fault: "timeout", link: "app-provider", toxic: { type: "timeout", attributes: { timeout: 0 } } },
  { fault: "latency", link: "app-database", toxic: { type: "latency", attributes: { latency: 5000 } } },
  { fault: "disabled", link: "app-database" },
];
// Each fault at its longest with its held commit and its settling, the kill, and the drain of the held commits.
const NETWORK_CASE_SECONDS =
  NETWORK_FAULTS.length * (REACH_SECONDS + IN_FLIGHT_SECONDS + NETWORK_FAULT_MS / 1000 + SETTLE_SECONDS) +
  180;

const LOCK_MS = 20_000;
// An operation already claimed when the lock is taken may still end.
const IN_HAND_MS = 10_000;
const BETWEEN_HOLDS_MS = 60_000;
const CONNECTIONS_MS = 60_000;
const READS_A_SECOND = 50;
const MOST_SESSIONS = 400;
const LOCK_CASE_SECONDS = (LOCK_MS + BETWEEN_HOLDS_MS + CONNECTIONS_MS) / 1000 + 90;

const MAIL_OFF_MS = 120_000;
const MAIL_SLOW_MS = 60_000;
const MAIL_LATENCY_MS = 20_000;
const MAIL_DRAIN_SECONDS = 300;
const MAILS = 20;
// One short of the five tries a mail has.
const TRIES_MADE = 4;
const MAIL_CASE_SECONDS = (MAIL_OFF_MS + MAIL_SLOW_MS) / 1000 + MAIL_DRAIN_SECONDS;

// ---------------------------------------------------------------------------------------------------------------------
// The fault proxy, by its HTTP API on the port it publishes.

async function proxyCall(world, method, path, body) {
  const at = world.docker("port", containers(world, "toxiproxy")[0], "8474").split("\n")[0].trim();
  const answer = await fetch(`http://${at}${path}`, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  if (!answer.ok) throw new Error(`the proxy answered ${answer.status} to ${method} ${path}`);
}

/** One fault on one link: a toxic, or with none the link closed and refused. Answers how to take it away. */
export async function disturbLink(world, link, toxic) {
  if (!toxic) {
    await proxyCall(world, "POST", `/proxies/${link}`, { enabled: false });
    return () => proxyCall(world, "POST", `/proxies/${link}`, { enabled: true });
  }
  await proxyCall(world, "POST", `/proxies/${link}/toxics`, {
    name: "fault",
    stream: "downstream",
    ...toxic,
  });
  return () => proxyCall(world, "DELETE", `/proxies/${link}/toxics/fault`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 3: the network between the app and the provider or the database fails during a publish, then the database is killed.

// Waits for the operation to leave the send, and answers the effect each of its commit attempts ended with.
async function effectsOf(world, operation) {
  await until(
    world,
    async () => {
      const [found] = await rows(world, "SELECT state FROM app.operations WHERE id = $1", [operation]);
      return found.state !== "dispatching" && found.state !== "claimed";
    },
    "the operation leaving its send",
    SETTLE_SECONDS,
  );
  const attempts = await rows(
    world,
    "SELECT effect FROM app.operation_attempts WHERE operation_id = $1 AND step = 'commit'",
    [operation],
  );
  return attempts.map((one) => one.effect);
}

async function networkFault(world, seen, org, { fault, link, toxic }, evidence) {
  const noted = { fault, arrived: false, effects: [] };
  evidence.faults.push(noted);
  let clear = null;
  try {
    await world.control({ do: "hold", rule: org.commits });
    const held = await heldCommit(world, seen, org);
    noted.arrived = true;
    clear = await disturbLink(world, link, toxic);
    // The network does its work and answers into the fault.
    await world.control({ do: "hold", rule: null });
    await world.sleep(NETWORK_FAULT_MS);
    await clear();
    clear = null;
    noted.effects = await effectsOf(world, held.id);
  } finally {
    await world.control({ do: "hold", rule: null });
    if (clear) await clear();
  }
}

// The measurement turns PostgreSQL's log collector on, so its own files hold what `docker logs` no longer does.
const databaseLines = (world, pattern) =>
  Number(
    world.docker(
      "exec",
      containers(world, "postgres")[0],
      "sh",
      "-c",
      `cat "$PGDATA"/log/* | grep -cE '${pattern}' || true`,
    ),
  );

// Kills the database with commits in flight, and looks afterwards for every post whose create was answered.
async function killedDatabase(world, seen) {
  const created = [];
  const kill = {
    held: 0,
    senders: commitSenders("discord"),
    logged: false,
    asked: KILL_POSTS,
    answered: 0,
    missing: [],
  };
  await world.control({ do: "hold", rule: EVERY_COMMIT });
  try {
    for (let at = 0; at < KILL_POSTS; at += 1) {
      const target = world.targets[at % world.targets.length];
      const own = { name: "helper", cookie: world.helper };
      const made = await request(world, seen, own, {
        what: "create a post",
        method: "POST",
        path: postsPath(target),
        body: draftOf(target, `held ${randomUUID()}`),
        key: randomUUID(),
      });
      if (!made.data) continue;
      created.push(made.data.id);
      await request(world, seen, own, {
        what: "publish a post",
        method: "POST",
        path: `${postsPath(target)}/${made.data.id}/publish`,
        body: {},
        key: randomUUID(),
        etag: `"${made.data.version_id}"`,
      });
    }
    const enough = async () => {
      const [found] = await rows(world, "SELECT count(*) FROM app.operations WHERE state = 'dispatching'");
      kill.held = Number(found.count);
      return kill.held >= kill.senders;
    };
    // Fewer is not an error here: the judge says so from the count.
    await until(world, enough, "every sender's commit in flight", 60).catch(() => undefined);
    const database = containers(world, "postgres")[0];
    const uncleanBefore = databaseLines(world, "not properly shut down");
    world.docker("kill", database);
    world.docker("start", database);
    await world.reconnect();
    kill.logged = databaseLines(world, "not properly shut down") > uncleanBefore;
  } finally {
    await world.control({ do: "hold", rule: null });
  }
  kill.answered = created.length;
  const found = new Set(
    (await rows(world, "SELECT id FROM app.posts WHERE id = ANY($1)", [created])).map((one) => one.id),
  );
  kill.missing = created.filter((post) => !found.has(post));
  return kill;
}

export async function networkFaultPhase(run, world) {
  const org = world.leak[0];
  const seen = startOf(world);
  const evidence = { case: 3, cuts: [], faults: [], kill: null };
  await observing({ run, seen, world }, "case-3", evidence, async () => {
    let span;
    const work = () =>
      publishing(world, seen, async () => {
        await world.sleep(STEADY_MS);
        evidence.overdue = Number((await rows(world, OPEN_OVER_A_MINUTE))[0].count);
        span = { began: Date.now() };
        for (const fault of NETWORK_FAULTS) await networkFault(world, seen, org, fault, evidence);
        evidence.kill = await killedDatabase(world, seen);
        span.ended = Date.now();
      });
    const tail = { stopAfterSeconds: AFTER_FAULT_SECONDS };
    const load = await underLoad(world, "case3", FAULT_LOAD_SECONDS.case3, work, tail);
    evidence.load = load;
    evidence.fault = { began: onLoadClock(load, span.began), ended: onLoadClock(load, span.ended) };
    Object.assign(evidence, await aftermath(world, seen));
  });
  await concluded(run, "case-3", evidence, () => ledgerVerdicts(world, "case 3", false));
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 4: the pools held by a lock, then every connection of the database taken, with one copy of each and with two.

/** Reads posts at a steady rate as the seeded people, until `stop` answers true. */
async function reading(world, seen, stop) {
  const people = await world.people();
  const { workspace } = world.targets[0];
  const asked = [];
  for (let at = 0; !stop(); at += 1) {
    const tick = Date.now();
    const person = people[at % people.length];
    const one = { what: "read posts", method: "GET", path: postsPath({ workspace }) };
    asked.push(awaitedLater(request(world, seen, { name: "reader", cookie: person.cookie }, one)));
    await world.sleep(Math.max(0, 1000 / READS_A_SECOND - (Date.now() - tick)));
  }
  await Promise.all(asked);
}

export async function lockedAdmission(world, seen) {
  const holder = await world.connect();
  const hold = { reads: 0, published: 0, refused: 0 };
  const before = seen.requests.length;
  let over = false;
  const reads = awaitedLater(reading(world, seen, () => over));
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK app.workspaces");
    await world.sleep(IN_HAND_MS);
    const from = await dbNow(world);
    await world.sleep(LOCK_MS - IN_HAND_MS);
    const [found] = await rows(
      world,
      `SELECT count(*) FROM public.perf_writes
         WHERE kind = 'operations' AND state = 'published' AND at > to_timestamp($1)`,
      [from / 1000],
    );
    hold.published = Number(found.count);
  } finally {
    await holder.query("ROLLBACK");
    await holder.end();
    over = true;
    await reads;
  }
  const own = seen.requests.slice(before).filter((one) => one.what === "read posts");
  hold.reads = own.length;
  hold.refused = seen.requests.slice(before).filter((one) => one.status === 503).length;
  return hold;
}

// Idle sessions as the superuser and as the owner until the database takes no more, then held.
export async function allConnections(world) {
  const sessions = [];
  const refusals = () => databaseLines(world, "too many clients already|remaining connection slots");
  const before = refusals();
  try {
    for (const role of ["postgres", "shoutory_owner"]) {
      while (sessions.length < MOST_SESSIONS) {
        try {
          sessions.push(await world.connect(role));
        } catch (error) {
          if (error.code !== "53300") throw error;
          break;
        }
      }
    }
    await world.sleep(CONNECTIONS_MS);
  } finally {
    await Promise.all(sessions.map((one) => one.end()));
  }
  return refusals() > before;
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 13: the mail server is closed and then slow while invitations are sent.

// One invitation, whose mail the app owes to `to`.
export async function invite(world, seen, to) {
  await world.client.query("DELETE FROM app.rate_buckets WHERE scope = 'invite'");
  const made = await request(
    world,
    seen,
    { name: "helper", cookie: world.helper },
    {
      what: "invite a person",
      method: "POST",
      path: `/api/v1/workspaces/${world.targets[0].workspace}/invitations`,
      body: { email: to, role_key: "editor" },
      key: randomUUID(),
    },
  );
  if (!made.data) throw new Error(`the invitation to ${to} answered ${made.noted.status}`);
}

/** How many mails to `to` the mail server holds. */
async function mailsTo(world, to) {
  const query = encodeURIComponent(`to:${to}`);
  const answer = await fetch(`${world.stack.mailUrl}/api/v1/search?query=${query}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!answer.ok) throw new Error(`the mail catcher answered ${answer.status}`);
  return (await answer.json()).messages_count;
}

async function mailRows(world, recipients) {
  const found = await rows(
    world,
    "SELECT recipient, state, attempts FROM app.email_outbox WHERE recipient = ANY($1)",
    [recipients],
  );
  return Object.fromEntries(found.map((one) => [one.recipient, one]));
}

async function mailDown(world, seen, recipients, last) {
  let clear = await disturbLink(world, "app-mail");
  try {
    const off = Date.now();
    for (const to of [...recipients, last]) await invite(world, seen, to);
    // A send already under way no longer matches the raised count, so its end writes nothing over it.
    await world.client.query(
      `UPDATE app.email_outbox SET attempts = $2, state = 'pending', claimed_until = NULL,
         next_attempt_at = clock_timestamp() WHERE recipient = $1`,
      [last, TRIES_MADE],
    );
    await world.sleep(Math.max(0, off + MAIL_OFF_MS - Date.now()));
    await clear();
    clear = await disturbLink(world, "app-mail", {
      type: "latency",
      attributes: { latency: MAIL_LATENCY_MS },
    });
    await world.sleep(MAIL_SLOW_MS);
  } finally {
    await clear();
  }
}

// What the receiver got of each mail and where each mail stands, with what the operator is told of the one that ran out.
async function mailsSeen(world, recipients, last) {
  const found = await mailRows(world, [...recipients, last]);
  const noted = async (to) => ({ to, received: await mailsTo(world, to), state: found[to]?.state });
  const mails = [];
  for (const to of recipients) mails.push(await noted(to));
  // The administrator's monitoring page counts the mails that ran out of tries.
  const [figures] = await rows(world, "SELECT app.work_figures(clock_timestamp()) -> 'mail' AS mail");
  return {
    mails,
    lastTry: { ...(await noted(last)), told: figures.mail },
    failedSends: Object.values(found).filter((one) => one.attempts > 1).length,
  };
}

export async function mailDownPhase(run, world) {
  const seen = startOf(world);
  const recipients = Array.from({ length: MAILS }, (_, at) => `stress-mail-${at}@e2e.test`);
  const last = "stress-mail-last@e2e.test";
  const evidence = { case: 13, cuts: [] };
  await observing({ run, seen, world }, "case-13", evidence, async () => {
    let span;
    const work = async () => {
      await world.sleep(STEADY_MS);
      evidence.overdue = Number((await rows(world, OPEN_OVER_A_MINUTE))[0].count);
      span = { began: Date.now() };
      await mailDown(world, seen, recipients, last);
      span.ended = Date.now();
      // Every mail has ended, or the wait is over and the judge says which have not.
      await until(
        world,
        async () => {
          const found = Object.values(await mailRows(world, [...recipients, last]));
          return found.every((one) => one.state === "sent" || one.state === "failed");
        },
        "the mail backlog draining",
        MAIL_DRAIN_SECONDS,
      ).catch(() => undefined);
      // Read as the wait ends: the load's tail would give a late mail more time than the case allows.
      Object.assign(evidence, await mailsSeen(world, recipients, last));
    };
    const tail = { stopAfterSeconds: AFTER_FAULT_SECONDS };
    const load = await underLoad(world, "case13", FAULT_LOAD_SECONDS.case13, work, tail);
    evidence.load = load;
    evidence.fault = { began: onLoadClock(load, span.began), ended: onLoadClock(load, span.ended) };
    evidence.requests = seen.requests;
  });
  await concluded(run, "case-13", evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 5: the ledger folder cannot be read, then the storage is an S3 gateway that is closed and then very slow while
// sixty exports wait for two workers.

const UNREADABLE_MS = 30_000;
const STORAGE_OFF_MS = 60_000;
const STORAGE_SLOW_MS = 360_000;
const STORAGE_LATENCY_MS = 40_000;
const EVENTS = 60;
const LAST_TRY_EVENTS = 5;
const EVENT_DRAIN_SECONDS = 300;
// The recreation of the app on the other storage, with its health checks.
const RECREATE_SECONDS = 90;
const STORAGE_CASE_SECONDS =
  (UNREADABLE_MS + STORAGE_OFF_MS + STORAGE_SLOW_MS) / 1000 + RECREATE_SECONDS + EVENT_DRAIN_SECONDS;

const loadSeconds = (work) => STEADY_MS / 1000 + work + AFTER_FAULT_SECONDS;
// The most each case's load lasts (case 4: of one of its two passes). The phase limits are worked out from these.
export const FAULT_LOAD_SECONDS = {
  case3: loadSeconds(NETWORK_CASE_SECONDS),
  case4: loadSeconds(LOCK_CASE_SECONDS),
  case13: loadSeconds(MAIL_CASE_SECONDS),
  case5: loadSeconds(STORAGE_CASE_SECONDS),
};

// Every claim and end of an outbox event and every export that became ready, noted by the database itself.
export const EVENT_NOTES_SQL = [
  `CREATE TABLE IF NOT EXISTS public.perf_events (id uuid, kind text,
     at timestamptz NOT NULL DEFAULT clock_timestamp())`,
  `CREATE OR REPLACE FUNCTION public.perf_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
     SET search_path TO 'pg_catalog', 'public', 'pg_temp' AS $$
     BEGIN
       IF TG_TABLE_NAME LIKE 'audit_export%' THEN
         IF NEW.state = 'ready' AND OLD.state <> 'ready' THEN
           INSERT INTO public.perf_events (id, kind) VALUES (NEW.id, 'ready');
         END IF;
       ELSIF NEW.dead_at IS NOT NULL AND OLD.dead_at IS NULL THEN
         INSERT INTO public.perf_events (id, kind) VALUES (NEW.id, 'dead');
       ELSIF NEW.dispatched_at IS NOT NULL AND OLD.dispatched_at IS NULL THEN
         INSERT INTO public.perf_events (id, kind) VALUES (NEW.id, 'done');
       ELSIF NEW.attempts > OLD.attempts THEN
         INSERT INTO public.perf_events (id, kind) VALUES (NEW.id, 'claimed');
       ELSIF NEW.attempts < OLD.attempts THEN
         INSERT INTO public.perf_events (id, kind) VALUES (NEW.id, 'returned');
       END IF;
       RETURN NEW;
     END $$`,
  ...["outbox", "audit_exports"].map(
    (table) => `CREATE OR REPLACE TRIGGER perf_event AFTER UPDATE ON app.${table}
       FOR EACH ROW EXECUTE FUNCTION public.perf_event()`,
  ),
];

// Workspaces of their own, since one export of a workspace runs at a time, each with the owner of the first target.
export const PLANT_WORKSPACES_SQL = `WITH owner AS (
    SELECT w.organization_id, m.user_id, m.role_id FROM app.workspaces w
      JOIN app.workspace_members m ON m.workspace_id = w.id WHERE w.id = $1 LIMIT 1),
  made AS (
    INSERT INTO app.workspaces (id, organization_id, name, default_tz, slug)
    SELECT uuidv7(), owner.organization_id, 'stress export ' || g, 'UTC', 'stress-export-' || g
      FROM owner, generate_series($2::int, $3::int) AS g
    RETURNING id)
  INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
  SELECT made.id, owner.user_id, owner.role_id FROM made, owner
  RETURNING workspace_id`;

// One audit export and its event a workspace, the event with the tries already spent.
export const PLANT_EXPORTS_SQL = `WITH asked AS (
    INSERT INTO app.audit_exports (id, workspace_id, requested_by, from_day, to_day, state, lease_expires_at, created_at)
    SELECT uuidv7(), m.workspace_id, m.user_id, current_date - 1, current_date, 'queued',
        clock_timestamp() + interval '1 hour', clock_timestamp()
      FROM app.workspace_members m WHERE m.workspace_id = ANY($1)
    RETURNING id, workspace_id)
  INSERT INTO app.outbox (workspace_id, type, payload, attempts)
  SELECT workspace_id, 'audit.export_requested', jsonb_build_object('export_id', id), $2 FROM asked
  RETURNING id, payload ->> 'export_id' AS export`;

const countOf = (notes, kind) => notes.filter((one) => one.kind === kind).length;

// How long each claim of one event was held. A claim after a failed handler waits its lease out by design, so of an
// event a worker spoke of, only a claim that ended counts.
const ENDS_CLAIM = new Set(["done", "returned"]);
const heldSeconds = (notes, told) =>
  notes.slice(1).flatMap((next, at) => {
    const claim = notes[at];
    const held = claim.kind === "claimed" && next.kind !== "dead" && (ENDS_CLAIM.has(next.kind) || !told);
    return held ? [(next.at - claim.at) / 1000] : [];
  });

// The lines a worker writes, with the event's id, for a handler it ran and could not mark done.
export const HANDLED = ["outbox handler failed", "outbox claim was lost before the mark"];

// Claims of an event that no handler ran under: each claim spends a try, and a claim given back returns it. A run that
// ended well left the `done` note; an event still open may have its latest claim in hand.
function triesLost({ id, notes }, lines) {
  const claims = countOf(notes, "claimed") - countOf(notes, "returned");
  const done = countOf(notes, "done");
  const logged = lines.filter((line) => line.includes(id) && HANDLED.some((said) => line.includes(said)));
  const handled = logged.length + done;
  const inHand = done + countOf(notes, "dead") === 0 ? 1 : 0;
  return claims - handled > inHand ? [{ id, claims, handled }] : [];
}

/**
 * What the notes and the workers' logs say of the planted events: a worker that tried one and failed logged its id.
 * The events planted on their last try count in `open` only.
 */
export function eventsSeen(planted, notes, logs, lastTry = []) {
  const byId = Map.groupBy(notes, (one) => one.id);
  const ended = (one) => (byId.get(one.id) ?? []).some(({ kind }) => kind === "done" || kind === "dead");
  const own = planted.map((one) => ({ ...one, notes: byId.get(one.id) ?? [], told: logs.includes(one.id) }));
  const lines = logs.split("\n");
  const doubled = ({ export: asked, notes: mine }) =>
    countOf(byId.get(asked) ?? [], "ready") > 1 || countOf(mine, "done") > 1;
  return {
    made: planted.length,
    deadUntried: own.filter((one) => countOf(one.notes, "dead") > 0 && !one.told).map((one) => one.id),
    twice: own.filter(doubled).map((one) => one.export),
    givenBack: own.reduce((sum, one) => sum + countOf(one.notes, "returned"), 0),
    oldestClaimSeconds: Math.max(0, ...own.flatMap((one) => heldSeconds(one.notes, one.told))),
    lostTries: own.flatMap((one) => triesLost(one, lines)),
    open: [...planted, ...lastTry].filter((one) => !ended(one)).length,
  };
}

const REFUSED = "503 restore";
// One request from inside a copy, printed as its status and whether it names the restore guard, or why it had no answer.
const askInside = (path, cookie) =>
  `fetch(${JSON.stringify(`http://127.0.0.1:3000${path}`)}, { headers: { cookie: ${JSON.stringify(cookie)} },
    signal: AbortSignal.timeout(10_000) }).then(
    async (answer) => console.log(answer.status, /"reason":"restore"/.test(await answer.text()) ? "restore" : ""),
    (error) => console.log(0, error.cause?.code ?? error.name));`;

/**
 * Asks a copy for the posts of a workspace for `ms`, tallies what it answered and counts the refusals of the restore
 * guard. The copy is asked itself: with its store unreadable it fails /readyz, and the balancer answers 503 without it.
 */
export async function askForRefusals(world, evidence, ms) {
  evidence.restoreAnswers ??= {};
  const script = askInside(postsPath(world.targets[0]), world.helper);
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    const said = inNode(world, apiOf(world, APIS[0]), script).trim();
    evidence.restoreAnswers[said] = (evidence.restoreAnswers[said] ?? 0) + 1;
    if (said === REFUSED) evidence.restoreRefusals += 1;
    await world.sleep(1000);
  }
}

export const UNREAD = "the ledger storage could not be read";

/** How many lines of both copies of the API say that the ledger storage could not be read. */
export const unreadLines = (world) =>
  APIS.flatMap((one) => world.logsOfBoth(apiOf(world, one)).split("\n")).filter((line) =>
    line.includes(UNREAD),
  ).length;

// The app moves to the gateway the way an operator moves storage: the restore marks go with it, or the empty store would
// say the database is a restored copy.
async function moveToGateway(world) {
  const api = apiOf(world, APIS[0]);
  const marks = inNode(
    world,
    api,
    "const fs = require('fs'); if (fs.existsSync('/ledger/marks')) console.log(fs.readdirSync('/ledger/marks').join(' '))",
  )
    .split(" ")
    .filter((name) => /^\d{20}$/.test(name));
  const gateway = containers(world, "s3")[0];
  const copies = marks.map((name) => `printf '%s' ${BigInt(name)} > /data/shoutory/marks/${name}`);
  world.docker("exec", gateway, "sh", "-c", ["mkdir -p /data/shoutory/marks", ...copies].join(" && "));
  world.recreate({ PERF_STORAGE_DRIVER: "s3" });
  await until(
    world,
    async () => Object.values(balancer(world)).filter((healthy) => healthy === 1).length === APIS.length,
    "both api copies on the gateway",
    RECREATE_SECONDS,
  );
}

async function plantExports(world, from, to, attempts) {
  const workspaces = await rows(world, PLANT_WORKSPACES_SQL, [world.targets[0].workspace, from, to]);
  return rows(world, PLANT_EXPORTS_SQL, [workspaces.map((one) => one.workspace_id), attempts]);
}

async function storageLost(world, evidence, planted) {
  const api = apiOf(world, APIS[0]);
  inNode(world, api, "require('fs').chmodSync('/ledger', 0)");
  try {
    await askForRefusals(world, evidence, UNREADABLE_MS);
  } finally {
    inNode(world, api, "require('fs').chmodSync('/ledger', 0o700)");
  }
  // Read before the move: it makes the copies anew, and their logs with them.
  evidence.storageUnread = unreadLines(world);
  await moveToGateway(world);
  let clear = await disturbLink(world, "app-storage");
  try {
    evidence.lastTry = await plantExports(world, 1, LAST_TRY_EVENTS, TRIES_MADE);
    await askForRefusals(world, evidence, STORAGE_OFF_MS);
    evidence.storageUnread += unreadLines(world);
    await clear();
    clear = await disturbLink(world, "app-storage", {
      type: "latency",
      attributes: { latency: STORAGE_LATENCY_MS },
    });
    planted.push(...(await plantExports(world, LAST_TRY_EVENTS + 1, LAST_TRY_EVENTS + EVENTS, 0)));
    await world.sleep(STORAGE_SLOW_MS);
  } finally {
    await clear();
  }
}

export async function storageLostPhase(run, world) {
  const seen = startOf(world);
  const evidence = { case: 5, cuts: [], restoreRefusals: 0 };
  const planted = [];
  await observing({ run, seen, world }, "case-5", evidence, async () => {
    for (const sql of EVENT_NOTES_SQL) await world.client.query(sql);
    let span;
    const work = async () => {
      await world.sleep(STEADY_MS);
      evidence.overdue = Number((await rows(world, OPEN_OVER_A_MINUTE))[0].count);
      span = { began: Date.now() };
      await storageLost(world, evidence, planted);
      span.ended = Date.now();
      const ids = [...planted, ...evidence.lastTry].map((one) => one.id);
      await until(
        world,
        async () => {
          const [open] = await rows(
            world,
            "SELECT count(*) FROM app.outbox WHERE id = ANY($1) AND dispatched_at IS NULL AND dead_at IS NULL",
            [ids],
          );
          return Number(open.count) === 0;
        },
        "the planted events ending",
        EVENT_DRAIN_SECONDS,
      ).catch(() => undefined);
    };
    const tail = { stopAfterSeconds: AFTER_FAULT_SECONDS };
    const load = await underLoad(world, "case5", FAULT_LOAD_SECONDS.case5, work, tail);
    evidence.load = load;
    evidence.fault = { began: onLoadClock(load, span.began), ended: onLoadClock(load, span.ended) };
    evidence.requests = seen.requests;
    const ids = [...planted, ...evidence.lastTry].flatMap((one) => [one.id, one.export]);
    const notes = await rows(
      world,
      "SELECT id, kind, at FROM public.perf_events WHERE id = ANY($1) ORDER BY at",
      [ids],
    );
    evidence.events = eventsSeen(planted, notes, workerLogs(world), evidence.lastTry);
    // What a dead event loses: the export of each one that was on its last try.
    evidence.lost = await rows(
      world,
      "SELECT state, reason, count(*)::int AS count FROM app.audit_exports WHERE id = ANY($1) GROUP BY state, reason",
      [evidence.lastTry.map((one) => one.export)],
    );
  });
  await concluded(run, "case-5", evidence);
}

// The second copy of the API and the second worker, stopped for the pass with one of each.
function secondPair(world) {
  return [apiOf(world, APIS[1]), workersOf(world)[1].id];
}

export async function heldPoolsPhase(run, world) {
  for (const copies of ["one copy", "two copies"]) {
    const name = `case-4-${copies.replace(" ", "-")}`;
    const seen = startOf(world);
    const evidence = { case: 4, copies, cuts: [] };
    const stopped = copies === "one copy" ? secondPair(world) : [];
    try {
      if (stopped.length > 0) world.docker("stop", ...stopped);
      await observing({ run, seen, world }, name, evidence, async () => {
        let span;
        const work = () =>
          publishing(world, seen, async () => {
            await world.sleep(STEADY_MS);
            evidence.overdue = Number((await rows(world, OPEN_OVER_A_MINUTE))[0].count);
            span = { began: Date.now() };
            evidence.hold = await lockedAdmission(world, seen);
            await world.sleep(BETWEEN_HOLDS_MS);
            evidence.connectionsRefused = await allConnections(world);
            span.ended = Date.now();
          });
        const tail = { stopAfterSeconds: AFTER_FAULT_SECONDS };
        const load = await underLoad(world, name, FAULT_LOAD_SECONDS.case4, work, tail);
        evidence.load = load;
        evidence.fault = { began: onLoadClock(load, span.began), ended: onLoadClock(load, span.ended) };
        Object.assign(evidence, await aftermath(world, seen));
      });
    } finally {
      if (stopped.length > 0) world.docker("start", ...stopped);
    }
    await concluded(run, name, evidence, () => ledgerVerdicts(world, `case 4, ${copies}`, false));
  }
}
