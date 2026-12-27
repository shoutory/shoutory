import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTenant } from "@shoutory/db/context";
import type { PgBoss } from "pg-boss";
import { afterEach, describe, expect, it } from "vitest";
import { subscribePublish } from "../../src/jobs/ledger/subscribe.js";
import { runTurn } from "../../src/jobs/ledger/turn.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import {
  admin,
  appPool,
  called,
  type Env,
  holdFirst,
  isCommit,
  ledger,
  logger,
  makeEnv,
  newWorkspace,
  type Plant,
  plant,
  queueOf,
  rows,
  scheduleThread,
  sleep,
  useDispatchEnv,
  workerPool,
} from "../support/ledger-dispatch-env.js";

useDispatchEnv();

const opened: Env[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((e) => e.close()));
});

// A network that takes `max` sends at once and then one every `window / max` seconds on each account.
async function network(max = 2, windowSeconds = 200, o: Parameters<typeof makeEnv>[0] = {}): Promise<Env> {
  const e = await makeEnv({
    ...o,
    manifest: { rateLimits: [{ name: "posts", scope: "account", key: "account", max, windowSeconds }] },
  });
  opened.push(e);
  await queueOf().createQueue(e.queueName, { policy: "short", retryLimit: 0 });
  return e;
}
const turn = (e: Env, o: { boss?: PgBoss; owner?: string } = {}) =>
  runTurn({
    pool: workerPool(),
    logger,
    registry: e.registry,
    adapters: e.adapters,
    fetchFor: e.fetchFor,
    credentials: e.credentials,
    queue: e.queueName,
    owner: o.owner ?? "line",
    closing: new AbortController().signal,
    boss: o.boss ?? queueOf(),
  });
async function turns(e: Env, count: number) {
  for (let n = 0; n < count; n++) await turn(e);
}

const channelOf = async (id: string) =>
  String((await rows("SELECT channel_id FROM app.operations WHERE id = $1", [id]))[0]?.channel_id);
// Seconds from now; a post not yet moved has its place equal to its due time.
const timed = (id: string, due: number, place = due) =>
  rows(
    `UPDATE app.operations SET due_at = now() + make_interval(secs => $2),
       next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
    [id, due, place],
  );
async function post(e: Env, due: number, o: Plant & { place?: number } = {}): Promise<string> {
  const { place, ...given } = o;
  const id = await plant(e, given);
  await timed(id, due, place);
  return id;
}
// `count` posts of one channel, in the order they fell due.
async function together(e: Env, count: number, o: Plant = {}) {
  const first = await post(e, -60, o);
  const channel = await channelOf(first);
  const ids: [string, ...string[]] = [first];
  for (let n = 1; n < count; n++) ids.push(await post(e, -60 + n, { ...o, channel }));
  return ids;
}
interface Row {
  state: string;
  reason_code: string | null;
  attempt_count: number;
  wait: number;
  attempts: number;
}
const row = async (id: string) =>
  (
    await rows(
      `SELECT state, reason_code, attempt_count,
         extract(epoch FROM next_attempt_at - clock_timestamp())::float8 AS wait,
         (SELECT count(*)::int FROM app.operation_attempts a WHERE a.operation_id = o.id) AS attempts
       FROM app.operations o WHERE o.id = $1`,
      [id],
    )
  )[0] as unknown as Row;
const near = (wait: number, seconds: number) => expect(Math.abs(wait - seconds)).toBeLessThan(8);

const bucket = async (e: Env, id: string) => {
  const [channel] = await rows(
    `SELECT c.provider_account_id AS account FROM app.channels c
       JOIN app.operations o ON o.channel_id = c.id WHERE o.id = $1`,
    [id],
  );
  return createHash("sha256")
    .update([e.providerId, "posts", "account", String(channel?.account)].join("\0"))
    .digest("hex");
};
const setTokens = async (e: Env, id: string, tokens: number) =>
  rows(
    `INSERT INTO app.rate_buckets (scope, key, tokens) VALUES ('account', $1, $2)
     ON CONFLICT (scope, key) DO UPDATE SET tokens = $2, refilled_at = clock_timestamp()`,
    [await bucket(e, id), tokens],
  );
const tokensOf = async (e: Env, id: string) => {
  const [found] = await rows("SELECT tokens FROM app.rate_buckets WHERE key = $1", [await bucket(e, id)]);
  return Number(found?.tokens);
};
const wakeUps = (e: Env) =>
  rows(
    `SELECT extract(epoch FROM start_after)::float8 AS at FROM pgboss.job
      WHERE name = $1 AND singleton_key LIKE 'due:%' AND state = 'created' ORDER BY start_after`,
    [e.queueName],
  );

// The owner's "Publish now" on a missed post: the old row stays, a new one is made and returned.
async function publishLate(missed: string): Promise<string> {
  const [found] = await rows(
    `SELECT o.workspace_id, o.variant_id, m.user_id FROM app.operations o
       JOIN app.workspace_members m ON m.workspace_id = o.workspace_id WHERE o.id = $1 LIMIT 1`,
    [missed],
  );
  await rows("UPDATE app.post_variants SET schedule_state = 'settled' WHERE id = $1", [found?.variant_id]);
  const owner = {
    principalKind: "user" as const,
    principalId: String(found?.user_id),
    workspaceIds: [String(found?.workspace_id)],
  };
  const made = await withTenant(appPool(), owner, (tx) =>
    tx.query("SELECT new_operation_id FROM app.resolve_operation($1, $2, 'publish_late', '{}'::jsonb)", [
      found?.workspace_id,
      missed,
    ]),
  );
  return String(made.rows[0]?.new_operation_id);
}

describe("the posts our own limit holds back", () => {
  it("6 due together: past the burst they wait pending, an interval apart in due order, no attempt", async () => {
    const e = await network();
    const ids = await together(e, 6);
    await turns(e, 6);
    for (const id of ids.slice(0, 2)) expect((await row(id)).state).toBe("published");
    for (const [n, id] of ids.slice(2).entries()) {
      const held = await row(id);
      expect(held).toMatchObject({ state: "pending", reason_code: null, attempt_count: 0, attempts: 0 });
      near(held.wait, 100 * (n + 1));
    }
  });

  it("each place has its wake-up at that second", async () => {
    const e = await network();
    const ids = await together(e, 5);
    await turns(e, 5);
    const places = await rows(
      `SELECT extract(epoch FROM next_attempt_at)::float8 AS at FROM app.operations
        WHERE id = ANY ($1) AND state = 'pending' ORDER BY next_attempt_at`,
      [ids],
    );
    const jobs = await wakeUps(e);
    expect([places.length, jobs.length]).toEqual([3, 3]);
    for (const [n, job] of jobs.entries()) {
      const after = Number(job.at) - Number(places[n]?.at);
      expect(after).toBeGreaterThan(0);
      expect(after).toBeLessThanOrEqual(1);
    }
  });

  it("the move and its wake-up are one: a wake-up that cannot be sent leaves the post claimed", async () => {
    const e = await network();
    const [first] = await together(e, 1);
    await setTokens(e, first, 0);
    const dead = { send: () => Promise.reject(new Error("no queue")) } as unknown as PgBoss;
    await expect(turn(e, { boss: dead })).rejects.toThrow("no queue");
    expect((await row(first)).state).toBe("claimed");
    expect(await wakeUps(e)).toEqual([]);
  });
});

describe("the order of a channel's line", () => {
  it("a post that falls due while others wait joins the end and spends no token", async () => {
    const e = await network();
    const ids = await together(e, 4);
    await turns(e, 4);
    const late = await post(e, -1, { channel: await channelOf(ids[0]) });
    await setTokens(e, late, 2);
    await turn(e);
    const held = await row(late);
    expect(held.state).toBe("pending");
    near(held.wait, 300);
    expect(await tokensOf(e, late)).toBeCloseTo(2, 0);
  });

  // The state a worker meets when it was still holding the third post while another one queued those after it.
  it("a post held back after later ones were queued takes its place before them, by its due time", async () => {
    const e = await network();
    const ids = await together(e, 7);
    const [earlier, mine, ...later] = ids as [string, string, ...string[]];
    await timed(earlier, -60, 100);
    for (const [n, id] of later.entries()) await timed(id, -58 + n, 200 + 100 * n);
    await turn(e);
    const held = await row(mine);
    expect(held.state).toBe("pending");
    near(held.wait, 200);
  });

  it("a post whose place has come takes its token, though one that fell due before it still waits", async () => {
    const e = await network();
    const [waiting] = await together(e, 1);
    await timed(waiting, -60, 100);
    const mine = await post(e, -30, { channel: await channelOf(waiting), place: -1 });
    await turn(e);
    expect((await row(mine)).state).toBe("published");
  });
});

describe("the places of a line refused again", () => {
  it("a line of 6 refused again from its head: an interval apart, none behind one that fell due later", async () => {
    const e = await network();
    const ids = await together(e, 6);
    for (const [n, id] of ids.entries()) await timed(id, -60 + n, n === 0 ? -1 : 10 * n);
    await setTokens(e, ids[0], 0);
    await turn(e);
    for (const [n, id] of [...ids.entries()].slice(1)) {
      await timed(id, -60 + n, -1);
      await turn(e);
    }
    for (const [n, id] of ids.entries()) near((await row(id)).wait, 100 * (n + 1));
  });

  it("places that come while the account is paused keep their order, an interval apart", async () => {
    const e = await network();
    const ids = await together(e, 4);
    await rows(
      `INSERT INTO app.rate_buckets (scope, key, tokens, paused_until, pause_reason)
       VALUES ('account', $1, 'Infinity', clock_timestamp() + interval '300 seconds', 'rate_limited')`,
      [await bucket(e, ids[0])],
    );
    for (const [n, id] of ids.entries()) await timed(id, -60 + n, -4 + n);
    await turns(e, 4);
    for (const [n, id] of ids.entries()) near((await row(id)).wait, 300 + 100 * n);
  });

  it("a post resumed as a new row, with others waiting, joins the end", async () => {
    const e = await network();
    const [ahead] = await together(e, 1);
    await timed(ahead, -90, 500);
    const missed = await post(e, -1, { state: "missed", channel: await channelOf(ahead) });
    const made = await publishLate(missed);
    await turn(e);
    const held = await row(made);
    expect(held).toMatchObject({ state: "pending", attempts: 0 });
    near(held.wait, 600);
  });
});

const placeOf = async (id: string) =>
  String(
    (await rows("SELECT next_attempt_at::text AS place FROM app.operations WHERE id = $1", [id]))[0]?.place,
  );

describe("a head and the post right behind it", () => {
  // The bucket answers 100 s. A later post's place lands this far ahead, a little before the head's own.
  const head = async (laterPlace: number) => {
    const e = await network(1, 100);
    const first = await post(e, -10, { place: -1 });
    const later = await post(e, -5, { place: laterPlace, channel: await channelOf(first) });
    await setTokens(e, first, 0);
    await turn(e);
    return { first, later };
  };

  it("a place a moment after a later post's becomes that post's place", async () => {
    const { first, later } = await head(99.8);
    expect((await row(first)).state).toBe("pending");
    expect(await placeOf(first)).toBe(await placeOf(later));
  });

  it("a later post a few seconds nearer is left alone", async () => {
    const { first } = await head(97);
    near((await row(first)).wait, 100);
    expect((await row(first)).wait).toBeGreaterThan(99);
  });

  it("of two posts at one place the older is claimed first", async () => {
    const e = await network(1, 100);
    const younger = await post(e, -10);
    const older = await post(e, -60, { channel: await channelOf(younger) });
    await rows(
      "UPDATE app.operations SET next_attempt_at = now() - interval '1 second' WHERE id = ANY ($1)",
      [[younger, older]],
    );
    await turn(e);
    expect((await row(older)).state).toBe("published");
  });
});

describe("what is not counted in a line", () => {
  it("a post admitted ahead of its time is not part of the line", async () => {
    const e = await network();
    const [first] = await together(e, 1);
    await setTokens(e, first, 0);
    await post(e, 200, { channel: await channelOf(first) });
    await turn(e);
    const held = await row(first);
    expect(held.state).toBe("pending");
    near(held.wait, 100);
  });
});

describe("the line under two workers", () => {
  it("two workers on one channel never send past the rate, nor place a post before an older one", async () => {
    const e = await network();
    const ids = await together(e, 10);
    const work = async (owner: string) => {
      while ((await turn(e, { owner })).kind !== "idle");
    };
    await Promise.all([work("one"), work("two")]);
    expect(e.commits.count).toBe(2);
    const held = (await Promise.all(ids.map(row))).filter((one) => one.state === "pending");
    expect(held).toHaveLength(8);
    // `held` is in due order. The waits are read at slightly different moments, hence the second of slack.
    for (const [n, one] of held.slice(1).entries())
      expect(one.wait).toBeGreaterThan((held[n] as Row).wait - 1);
  });

  // Neighbours held by two workers at once may swap, so no order is asked here.
  it("two workers drain a line in the time its rate gives, each post once", async () => {
    const e = await network(1, 1);
    const ids = await together(e, 8);
    const end = Date.now() + 25_000;
    const work = async (owner: string) => {
      while (Date.now() < end && e.commits.count < ids.length)
        if ((await turn(e, { owner })).kind === "idle") await sleep(100);
    };
    await Promise.all([work("one"), work("two")]);
    const sent = await rows(
      `SELECT o.id, extract(epoch FROM a.effect_started_at)::float8 AS at FROM app.operations o
         JOIN app.operation_attempts a ON a.operation_id = o.id AND a.step = 'commit'
        WHERE o.id = ANY ($1) ORDER BY a.effect_started_at`,
      [ids],
    );
    expect([sent.length, new Set(sent.map((one) => one.id)).size]).toEqual([8, 8]);
    const after = sent.map((one) => Number(one.at) - Number(sent[0]?.at));
    // The token is taken a moment before the commit is marked, hence the second of slack.
    for (const [n, seconds] of after.entries()) expect(seconds).toBeGreaterThan(n - 1);
    // Seven intervals of a second, and ten seconds for waits rounded up and a loaded machine.
    expect(after.at(-1)).toBeLessThan(17);
  }, 40_000);
});

describe("the bounds of a line", () => {
  it("another workspace's channel is neither counted in the line nor held up", async () => {
    const e = await network();
    const theirs = await together(e, 4, { workspace: await newWorkspace() });
    await turns(e, 4);
    const mine = await together(e, 3);
    await turns(e, 3);
    for (const id of mine.slice(0, 2)) expect((await row(id)).state).toBe("published");
    const held = await row(mine[2] as string);
    expect(held.state).toBe("pending");
    near(held.wait, 100);
    near((await row(theirs[3] as string)).wait, 200);
  });

  // A place is kept past the 900 s that bound a bucket's own wait: the late window ends what does not make it, and
  // a long line must not turn into paused posts that lose their order.
  it("a place 1600 s away stays pending, never paused: only the late window ends a line", async () => {
    const e = await network();
    const [ahead] = await together(e, 1);
    await timed(ahead, -90, 1500);
    const late = await post(e, -1, { channel: await channelOf(ahead) });
    await turn(e);
    const held = await row(late);
    expect(held).toMatchObject({ state: "pending", reason_code: null });
    near(held.wait, 1600);
  });

  it("a bucket wait past the longest retry wait still pauses the post", async () => {
    const e = await network(1, 3600);
    const [first] = await together(e, 1);
    await setTokens(e, first, 0);
    await turn(e);
    expect(await row(first)).toMatchObject({ state: "paused", reason_code: "provider_cooldown" });
  });
});

describe("a publish job while one commit hangs", () => {
  it("a post that falls due meanwhile is sent before the hung commit ends", async () => {
    const hold = holdFirst(isCommit);
    const e = await network(100, 100, { hold, lease: 60 });
    const closing = new AbortController();
    await subscribePublish({
      pool: workerPool(),
      boss: queueOf(),
      registry: e.registry,
      logger,
      adapters: e.adapters,
      fetchFor: e.fetchFor,
      credentials: e.credentials,
      owner: "hung",
      closing: closing.signal,
      storage: createFsDriver(join(tmpdir(), "shoutory-line-unused")),
    });
    const stuck = await post(e, -1);
    await queueOf().send(e.queueName, {}, { singletonKey: e.queueName, retryLimit: 0 });
    await called(hold);
    // The other senders have found nothing by now.
    await sleep(2_000);
    const late = await post(e, -1);
    try {
      for (let n = 0; n < 50 && (await row(late)).state !== "published"; n++) await sleep(100);
      expect((await row(late)).state).toBe("published");
      expect((await row(stuck)).state).toBe("dispatching");
    } finally {
      hold.release();
      await queueOf().offWork(e.queueName, { wait: true });
    }
  }, 30_000);
});

// [case, how the operation is planted, its part]: none of these looks at the line or joins it.
const OUTSIDE: [string, Plant, number][] = [
  ["an edit", { action: { kind: "edit", externalId: "remote-1" } }, 0],
  ["a delete", { action: { kind: "delete", externalId: "remote-2" } }, 0],
  ["a later part of a started post", {}, 1],
];
// One operation of that kind, due now, on a channel where a post waits 500 s.
async function beside(how: Plant, part: number, tokens: number) {
  const e = await network();
  const [ahead] = await together(e, 1);
  await timed(ahead, -90, 500);
  const mine = await post(e, -1, { ...how, channel: await channelOf(ahead) });
  await rows("UPDATE app.operations SET part_index = $2 WHERE id = $1", [mine, part]);
  await setTokens(e, mine, tokens);
  await turn(e);
  return { e, mine };
}

describe("what is outside the line", () => {
  it.each(OUTSIDE)(
    "%s refused by the bucket waits its time, pending with a wake-up",
    async (_n, how, part) => {
      const { e, mine } = await beside(how, part, 0);
      const held = await row(mine);
      expect(held).toMatchObject({ state: "pending", attempt_count: 0 });
      near(held.wait, 100);
      expect(await wakeUps(e)).toHaveLength(1);
    },
  );

  it.each(OUTSIDE)("%s takes its token past the posts that wait", async (_n, how, part) => {
    const { e, mine } = await beside(how, part, 1);
    expect(await tokensOf(e, mine)).toBeLessThan(0.5);
  });
});

// The network refuses the next call of the route for its rate and names a wait.
const limited = (e: Env, seconds: number, route: "commit" | "edit" | "delete" = "commit") =>
  e.sim.arm(route, { kind: "respond", status: 429, retryAfter: String(seconds) });
const unpause = async (e: Env, id: string) =>
  rows("UPDATE app.rate_buckets SET paused_until = NULL WHERE key = $1", [await bucket(e, id)]);
const sendsOf = (ids: string[]) =>
  rows(
    `SELECT operation_id AS id, extract(epoch FROM effect_started_at)::float8 AS at FROM app.operation_attempts
      WHERE operation_id = ANY ($1) AND step = 'commit' ORDER BY effect_started_at`,
    [ids],
  );

describe("a post the network refuses for its rate", () => {
  it.each([["one worker"], ["two workers", "second"]])(
    "stays ahead of the later posts of its channel and goes in seconds with no tick (%s)",
    async (_name, second?: string) => {
      const e = await network(10, 10);
      const ids = await together(e, 3);
      limited(e, 2);
      await turn(e);
      const places = await rows(
        "SELECT extract(epoch FROM next_attempt_at)::float8 AS at FROM app.operations WHERE id = $1",
        [ids[0]],
      );
      const [job] = await wakeUps(e);
      const end = Date.now() + 15_000;
      const work = async (owner: string) => {
        while (Date.now() < end && e.commits.count < 4)
          if ((await turn(e, { owner })).kind === "idle") await sleep(100);
      };
      await Promise.all([work("one"), ...(second === undefined ? [] : [work(second)])]);
      const sent = await sendsOf(ids);
      expect(sent.slice(0, 2).map((one) => one.id)).toEqual([ids[0], ids[0]]);
      expect(Number(sent[1]?.at) - Number(sent[0]?.at)).toBeLessThan(6);
      expect(new Set(sent.slice(2).map((one) => one.id))).toEqual(new Set(ids.slice(1)));
      // The head had a wake-up of its own for its second.
      expect(Number(job?.at) - Number(places[0]?.at)).toBeGreaterThan(0);
    },
    40_000,
  );

  it("keeps its place through three refusals, none of them counted, and ends missed with the reason", async () => {
    const e = await network(10, 10);
    const [head, follower] = (await together(e, 2)) as unknown as [string, string];
    for (const least of [0, 55, 295]) {
      // The head's second has come first; the follower's has come too, and it must go back behind the head.
      await timed(head, -60, -120);
      await timed(follower, -59, -1);
      await unpause(e, head);
      limited(e, 1);
      await turn(e);
      const refused = await row(head);
      expect(refused).toMatchObject({ state: "pending", reason_code: null });
      expect(refused.wait).toBeGreaterThan(least);
      await turn(e);
      const behind = await row(follower);
      expect(behind).toMatchObject({ state: "pending", attempts: 0 });
      expect(behind.wait).toBeGreaterThan(refused.wait);
    }
    expect(await row(head)).toMatchObject({ attempt_count: 3 });
    await rows("UPDATE app.operations SET lateness_deadline = now() - interval '1 second' WHERE id = $1", [
      head,
    ]);
    await e.tick();
    expect(await row(head)).toMatchObject({ state: "missed", reason_code: "provider_not_accepting" });
  }, 30_000);
});

// Turns until nothing is claimable.
async function drain(e: Env, owner = "line") {
  while ((await turn(e, { owner })).kind !== "idle");
}
const claimsOf = async (ids: string[]) =>
  Number(
    (
      await rows(
        `SELECT count(*)::int AS n FROM app.outbox WHERE type = 'operation.claimed'
           AND payload ->> 'operation_id' = ANY ($1::text[])`,
        [ids],
      )
    )[0]?.n,
  );
// Each waiting post's place in seconds after the first place, in the order of the ids given.
const placesOf = async (ids: string[]) => {
  const found = await rows(
    `SELECT extract(epoch FROM o.next_attempt_at - min(o.next_attempt_at) OVER ())::float8 AS after
       FROM app.operations o JOIN unnest($1::uuid[]) WITH ORDINALITY AS a (id, n) ON a.id = o.id
      WHERE o.state = 'pending' AND o.next_attempt_at > o.due_at ORDER BY a.n`,
    [ids],
  );
  return found.map((one) => Math.round(Number(one.after)));
};
const spaced = (count: number, step = 100) => Array.from({ length: count }, (_, n) => n * step);
// The places come, their order kept.
const comeDue = (ids: string[]) =>
  rows(
    `UPDATE app.operations SET next_attempt_at = next_attempt_at - interval '1 day'
      WHERE id = ANY ($1) AND state = 'pending'`,
    [ids],
  );
// A token every 100 s and a burst that holds a whole line, so that the test says when the bucket has one.
const wide = () => network(864, 86_400);
// Every one of them due already, one second apart.
async function allDue(e: Env, count: number) {
  const first = await post(e, -900);
  const channel = await channelOf(first);
  const ids: [string, ...string[]] = [first];
  for (let n = 1; n < count; n++) ids.push(await post(e, -900 + n, { channel }));
  return ids;
}

describe("the places of a whole line, given by its first held post", () => {
  it("135 posts take one claim each beyond the first pass, and go out by their time, then id", async () => {
    const e = await wide();
    const ids = await allDue(e, 135);
    await setTokens(e, ids[0], 1);
    await drain(e);
    expect(await claimsOf(ids)).toBe(2);
    expect(await placesOf(ids.slice(1))).toEqual(spaced(134));
    expect(await wakeUps(e)).toHaveLength(134);
    await setTokens(e, ids[0], 1000);
    await comeDue(ids);
    await drain(e);
    expect(await claimsOf(ids)).toBe(136);
    expect((await sendsOf(ids)).map((one) => one.id)).toEqual(ids);
  }, 120_000);

  it("two workers at once give each post the place of its turn, and it goes out in it", async () => {
    const e = await wide();
    const ids = await together(e, 20);
    await setTokens(e, ids[0], 0);
    await Promise.all([drain(e, "one"), drain(e, "two")]);
    const claimed = await claimsOf(ids);
    expect(claimed).toBeLessThanOrEqual(2);
    expect(await placesOf(ids)).toEqual(spaced(20));
    await setTokens(e, ids[0], 1000);
    await comeDue(ids);
    await drain(e);
    expect(await claimsOf(ids)).toBe(claimed + 20);
    expect((await sendsOf(ids)).map((one) => one.id)).toEqual(ids);
  }, 30_000);

  it("a row another transaction holds keeps its turn free, and is not waited for", async () => {
    const e = await wide();
    const ids = await together(e, 4);
    await setTokens(e, ids[0], 0);
    const before = await standing(ids[2] as string);
    await admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM app.operations WHERE id = $1 FOR UPDATE", [ids[2]]);
      await turn(e);
      await client.query("ROLLBACK");
    });
    expect(await standing(ids[2] as string)).toEqual(before);
    expect(await placesOf(ids)).toEqual([0, 100, 300]);
  }, 30_000);

  it("past the bound of 500 the rest are placed by the next one held, at the end of the line", async () => {
    const e = await wide();
    const ids = await allDue(e, 503);
    await setTokens(e, ids[0], 0);
    await turn(e);
    expect(await placesOf(ids)).toEqual(spaced(501));
    await turn(e);
    expect(await placesOf(ids)).toEqual(spaced(503));
    expect(await claimsOf(ids)).toBe(2);
  }, 120_000);
});

// [what it is, how it is planted, what is then done to it]: each falls due between the head and the follower.
const KEPT: [string, Plant, string][] = [
  ["a post published at once", {}, "priority = true, queue = 'publish.elsewhere'"],
  ["a later part of a post", {}, "part_index = 1"],
  ["a post a person holds", { state: "cancelled" }, "reason_code = NULL"],
  ["a post paused for the network", { state: "paused" }, "reason_code = 'provider_cooldown'"],
  [
    "a post not yet due",
    {},
    "due_at = now() + interval '1 hour', next_attempt_at = now() + interval '1 hour'",
  ],
];
const standing = (id: string) =>
  rows(
    "SELECT state, next_attempt_at::text AS place, fencing_token::text AS token FROM app.operations WHERE id = $1",
    [id],
  );
// A head with no token, the other post, and a follower that must be placed.
async function around(how: Plant, set: string) {
  const e = await wide();
  const [head] = await together(e, 1);
  const channel = await channelOf(head);
  const other = await post(e, -50, { ...how, channel });
  await rows(`UPDATE app.operations SET ${set} WHERE id = $1`, [other]);
  const follower = await post(e, -40, { channel });
  await setTokens(e, head, 0);
  return { e, head, other, follower };
}

// A claimed post goes back as a turn that ends without a send leaves it.
const released = (id: string) =>
  rows(
    "UPDATE app.operations SET state = 'pending', last_actor = 'W', next_attempt_at = due_at WHERE id = $1",
    [id],
  );

describe("the turn a claimed post keeps", () => {
  it("one claimed after the head finds its own turn free, and nobody is claimed again for it", async () => {
    const { e, head, other, follower } = await around({ state: "claimed" }, "reason_code = NULL");
    const before = await standing(other);
    await turn(e);
    expect(await standing(other)).toEqual(before);
    expect(await placesOf([head, follower])).toEqual([0, 200]);
    await released(other);
    await turn(e);
    expect(await placesOf([head, other, follower])).toEqual([0, 100, 200]);
    expect(await claimsOf([head, other, follower])).toBe(2);
  });

  it("one claimed before the head keeps the first turn, and the head stands behind it", async () => {
    const e = await wide();
    const [head] = await together(e, 1);
    const channel = await channelOf(head);
    const earlier = await post(e, -70, { state: "claimed", channel });
    const follower = await post(e, -40, { channel });
    await setTokens(e, head, 0);
    await turn(e);
    near((await row(head)).wait, 200);
    await released(earlier);
    await turn(e);
    expect(await placesOf([earlier, head, follower])).toEqual([0, 100, 200]);
    expect(await claimsOf([earlier, head, follower])).toBe(2);
  });

  it("a post stands behind a placed post that fell due before it", async () => {
    const { e, head, other, follower } = await around({}, "next_attempt_at = now() + interval '900 seconds'");
    const before = await standing(other);
    await turn(e);
    expect(await standing(other)).toEqual(before);
    const [, placed, behind] = (await placesOf([head, other, follower])) as [number, number, number];
    expect(placed).toBeGreaterThan(700);
    expect(behind - placed).toBe(100);
  });
});

describe("what the first held post leaves alone", () => {
  it("a post of another workspace keeps what it has", async () => {
    const e = await wide();
    const [head, follower] = (await together(e, 2)) as unknown as [string, string];
    const other = await post(e, -50, { workspace: await newWorkspace() });
    await setTokens(e, head, 0);
    const before = await standing(other);
    await turn(e);
    expect(await standing(other)).toEqual(before);
    expect(await placesOf([head, follower])).toEqual([0, 100]);
  });

  it("a job of one workspace cannot place the line of another", async () => {
    const e = await wide();
    const [head] = await together(e, 1);
    const [found] = await rows("SELECT workspace_id FROM app.operations WHERE id = $1", [head]);
    const elsewhere = {
      principalKind: "job" as const,
      jobPurpose: "ledger",
      workspaceIds: [await newWorkspace()],
    };
    await expect(
      withTenant(workerPool(), elsewhere, (tx) =>
        tx.query("SELECT * FROM app.operation_line_place($1, $2, 100, 500)", [found?.workspace_id, head]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it.each(KEPT)("%s keeps what it has", async (_name, how, set) => {
    const { e, head, other, follower } = await around(how, set);
    const before = await standing(other);
    await turn(e);
    expect(await standing(other)).toEqual(before);
    expect(await placesOf([head, follower])).toEqual([0, 100]);
  });

  it("a post of another channel keeps what it has", async () => {
    const e = await wide();
    const [head, follower] = (await together(e, 2)) as unknown as [string, string];
    const other = await post(e, -50);
    await setTokens(e, head, 0);
    const before = await standing(other);
    await turn(e);
    expect(await standing(other)).toEqual(before);
    expect(await placesOf([head, follower])).toEqual([0, 100]);
  });
});

describe("a placed line that does not stay as it was", () => {
  // A move and a discard end the old send this way too.
  it("a placed post that is then cancelled sends nothing for its old place", async () => {
    const e = await wide();
    const ids = await together(e, 4);
    await setTokens(e, ids[0], 0);
    await turn(e);
    expect(await placesOf(ids)).toEqual(spaced(4));
    const gone = ids[2] as string;
    await rows("UPDATE app.operations SET state = 'cancelled', last_actor = 'U' WHERE id = $1", [gone]);
    await setTokens(e, ids[0], 1000);
    await comeDue(ids);
    await drain(e);
    expect((await sendsOf(ids)).map((one) => one.id)).toEqual(ids.filter((id) => id !== gone));
  }, 30_000);

  // Past its window a post goes to the sweep's verdict, placed by the line as one that placed itself.
  it("a place past the window for late posts ends missed, with nothing sent", async () => {
    const e = await wide();
    const ids = await together(e, 2);
    const [, late] = ids as unknown as [string, string];
    await rows("UPDATE app.operations SET lateness_deadline = now() + interval '50 seconds' WHERE id = $1", [
      late,
    ]);
    await setTokens(e, ids[0], 0);
    await turn(e);
    expect(await placesOf(ids)).toEqual([0, 100]);
    await rows(
      `UPDATE app.operations SET next_attempt_at = next_attempt_at - interval '200 seconds',
         lateness_deadline = lateness_deadline - interval '200 seconds' WHERE id = $1`,
      [late],
    );
    await ledger("SELECT app.sweep_due_moves()");
    expect(await row(late)).toMatchObject({ state: "missed", attempts: 0 });
  });

  it("a turn that dies after the placing leaves nothing placed", async () => {
    const e = await wide();
    const ids = await together(e, 4);
    await setTokens(e, ids[0], 0);
    let sends = 0;
    const dies = {
      send: async (...args: Parameters<PgBoss["send"]>) => {
        if (++sends > 1) throw new Error("died");
        return queueOf().send(...args);
      },
    } as unknown as PgBoss;
    await expect(turn(e, { boss: dies })).rejects.toThrow("died");
    expect(await placesOf(ids)).toEqual([]);
    expect((await row(ids[0])).state).toBe("claimed");
    expect(await wakeUps(e)).toEqual([]);
  });
});

describe("what else the network refuses for its rate", () => {
  it("is not moved when the wake-up cannot be sent", async () => {
    const e = await network(10, 10);
    const [first] = await together(e, 1);
    limited(e, 2);
    const dead = { send: () => Promise.reject(new Error("no queue")) } as unknown as PgBoss;
    await expect(turn(e, { boss: dead })).rejects.toThrow("no queue");
    expect((await row(first)).state).toBe("dispatching");
    expect(await wakeUps(e)).toEqual([]);
  }, 30_000);

  it("brings a later part of a post back by its wake-up", async () => {
    const e = await network(10, 10);
    const { variant } = await scheduleThread(e, [{ kind: "thread_reply", text: "part 1" }]);
    await e.tick();
    expect(await e.turn()).toMatchObject({ to: "published" });
    await e.tick();
    const before = (await wakeUps(e)).length;
    limited(e, 2);
    await e.turn();
    const [part] = await rows("SELECT id FROM app.operations WHERE variant_id = $1 AND part_index = 1", [
      variant,
    ]);
    expect(await row(String(part?.id))).toMatchObject({ state: "pending", attempt_count: 1 });
    expect(await wakeUps(e)).toHaveLength(before + 1);
  }, 30_000);

  // These are never in a line, and they wait as they did.
  it.each(["edit", "delete"] as const)(
    "leaves a refused %s to wait for its retry",
    async (kind) => {
      const e = await network(10, 10);
      const mine = await post(e, -1, { action: { kind, externalId: "remote-1" } });
      limited(e, 2, kind);
      await turn(e);
      expect(await row(mine)).toMatchObject({ state: "retry_wait", attempts: 1 });
      expect(await wakeUps(e)).toEqual([]);
    },
    30_000,
  );
});
