import { randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
import { createAppPool } from "@shoutory/db/pool";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { createEventHub, type EventHub, type Subscription } from "../../src/realtime/hub.js";
import { emitEvents, plantMany } from "../support/calendar-plant.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The one reader of a process: rows that never match (a type of outbox row the calendar does not follow) are read once and
// not again, because a page that comes back short moves the cursor to the visibility horizon it was read at.
let fx: Fixture;
let hub: EventHub;
let pool: ReturnType<typeof createAppPool>;
let ws: string;
let owner: string;
let channel: string;
const cursors: string[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Pool = ReturnType<typeof createAppPool>;
const bound = (target: object, key: string | symbol) => {
  const value = Reflect.get(target, key);
  return typeof value === "function" ? value.bind(target) : value;
};

// The pool as the reader sees it, noting the cursor of each read of the outbox.
const watched = (real: Pool): Pool =>
  new Proxy(real, {
    get(target, key) {
      if (key !== "connect") return bound(target, key);
      return async () =>
        new Proxy(await target.connect(), {
          get(client, name) {
            if (name !== "query") return bound(client, name);
            return (text: unknown, params?: unknown[]) => {
              if (typeof text === "string" && text.includes("calendar_events_since"))
                cursors.push(String(params?.[0]));
              return (Reflect.get(client, name) as (...args: unknown[]) => unknown).call(
                client,
                text,
                params,
              );
            };
          },
        });
    },
  });

const unmatched = (count: number) =>
  fx.admin(async (client) =>
    BigInt(
      (
        await client.query(
          `INSERT INTO app.outbox (workspace_id, type, payload)
           SELECT $1, 'media.uploaded', '{}'::jsonb FROM generate_series(1, $2::int) RETURNING xid::text`,
          [ws, count],
        )
      ).rows[0].xid,
    ),
  );

interface Fault {
  fails: (sql: string) => boolean;
  failed: number;
  asked: number;
}

// A pool whose statements fail where `fault` says so.
function faulty(real: Pool, fault: Fault): Pool {
  const query =
    (target: object) =>
    (...args: unknown[]) => {
      fault.asked += 1;
      if (fault.fails(String(args[0]))) {
        fault.failed += 1;
        return Promise.reject(new Error("read refused"));
      }
      return (Reflect.get(target, "query") as (...all: unknown[]) => unknown).apply(target, args);
    };
  return new Proxy(real, {
    get(target, key) {
      if (key === "query") return query(target);
      if (key !== "connect") return bound(target, key);
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get: (held, name) => (name === "query" ? query(held) : bound(held, name)),
        });
      };
    },
  });
}

const horizon = () =>
  fx.admin(async (client) =>
    BigInt((await client.query("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS h")).rows[0].h),
  );
// A stream as the route opens it: it starts at the horizon of that moment.
const join = async (on: EventHub) => on.subscribe(ws, owner, await horizon());
// The same on a watched hub, once the read its opening may start is over.
async function opened(on: EventHub, fault: Fault): Promise<Subscription> {
  const stream = await join(on);
  await sleep(100);
  await read(fault, -1);
  return stream;
}
// The events a stream receives until it has `count` of them, or nothing more comes.
async function collect(stream: Subscription, count: number) {
  const got = [];
  while (got.length < count) {
    const { events } = await stream.next(2_000);
    if (events.length === 0) break;
    got.push(...events);
  }
  return got;
}

// A hub of its own that reads only when it is woken.
async function faultyHub(options: { safetyReadMs?: number; gatherMs?: number } = {}) {
  const fault: Fault = { fails: () => false, failed: 0, asked: 0 };
  const lines: string[] = [];
  // The hub's clock, moved by hand.
  const clock = { at: Date.now() };
  const own = createEventHub({
    pool: faulty(pool, fault),
    listenUrl: fx.db.url("app"),
    logger: createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } }),
    now: () => clock.at,
    safetyReadMs: 3_600_000,
    gatherMs: 0,
    ...options,
  });
  // The listener is up before anything is written, so no wake-up is lost to its start.
  await sleep(500);
  return { hub: own, fault, lines, clock };
}

// Until a hub has asked its database something since `since` and then nothing for a while: its read is over.
async function read(fault: Fault, since: number): Promise<void> {
  let seen: number;
  do {
    seen = fault.asked;
    await sleep(100);
  } while (fault.asked === since || fault.asked !== seen);
}

// One wake-up of the readers, and the read it starts.
const wake = async (fault: Fault) => {
  const since = fault.asked;
  await unmatched(1);
  await read(fault, since);
};

const wakes = async (fault: Fault, count: number) => {
  for (let looks = 0; looks < count; looks += 1) await wake(fault);
};
const states = (sql: string) => sql.includes("calendar_events_since");
const stateEvent = async () => emitEvents(fx, ws, await plantMany(fx, ws, channel, owner, 1));
const typesOf = async (stream: Subscription) => (await stream.next(3_000)).events.map((event) => event.type);

beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "reader-org");
  owner = founder.id;
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  await addWorkspaceMember(fx, ws, owner, "editor");
  channel = await seedChannel(fx, ws, "connected", "reader-c1", "fixture_oauth");
  pool = createAppPool(fx.db.url("app"), () => undefined);
  const quiet = createLogger({ secrets: [], stream: { write: () => undefined } });
  hub = createEventHub({
    pool: watched(pool),
    listenUrl: fx.db.url("app"),
    logger: quiet,
    now: Date.now,
    safetyReadMs: 3_600_000,
  });
  await sleep(1_000);
});
afterAll(async () => {
  await hub.close();
  await pool.end();
  await fx.close();
});

describe("the cursor of the reader", () => {
  it("moves past rows that never match once a short page has been read, so they are not read again", async () => {
    const stream = await join(hub);
    const written = await unmatched(3);
    await sleep(700);
    await unmatched(1);
    await sleep(700);
    expect(cursors.length).toBeGreaterThanOrEqual(3);
    expect(BigInt(cursors.at(-1) as string)).toBeGreaterThanOrEqual(written);
    stream.release();
  });
});

describe("a reader with no stream", () => {
  it("asks the database nothing, at a wake-up or at a safety read", async () => {
    const { hub: own, fault } = await faultyHub({ safetyReadMs: 100 });
    try {
      await stateEvent();
      await sleep(400);
      expect(fault.asked).toBe(0);
      const stream = await join(own);
      await sleep(400);
      expect(fault.asked).toBeGreaterThan(0);
      stream.release();
      await sleep(200);
      const after = fault.asked;
      await stateEvent();
      await sleep(400);
      expect(fault.asked).toBe(after);
    } finally {
      await own.close();
    }
  });

  it("hands on an event committed between the stream's start and its first read, once", async () => {
    const { hub: own, fault } = await faultyHub();
    try {
      const from = await horizon();
      await stateEvent();
      const stream = own.subscribe(ws, owner, from);
      expect((await collect(stream, 1)).map((event) => event.type)).toEqual(["state"]);
      await wake(fault);
      expect((await stream.next(0)).events).toEqual([]);
    } finally {
      await own.close();
    }
  });

  it("gives a stream that opens after others closed what follows its start and nothing older", async () => {
    const { hub: own, fault } = await faultyHub();
    try {
      (await opened(own, fault)).release();
      await stateEvent();
      const stream = await opened(own, fault);
      expect((await stream.next(0)).events).toEqual([]);
      await stateEvent();
      expect((await collect(stream, 1)).map((event) => event.type)).toEqual(["state"]);
    } finally {
      await own.close();
    }
  });
});

describe("events that come close together", () => {
  it("are read a few at a time, in their order, with none lost", async () => {
    const { hub: own, fault } = await faultyHub({ gatherMs: 250 });
    try {
      const stream = await opened(own, fault);
      let reads = 0;
      fault.fails = (sql) => {
        if (states(sql)) reads += 1;
        return false;
      };
      const from = Date.now();
      for (let sent = 0; sent < 50; sent += 1) await stateEvent();
      const got = await collect(stream, 50);
      const took = Date.now() - from;
      expect(got).toHaveLength(50);
      const xids = got.map((event) => BigInt(event.xid));
      expect(xids).toEqual([...xids].sort((a, b) => (a < b ? -1 : 1)));
      // One read for each quarter of a second the events took, and one at each end.
      expect(reads).toBeLessThanOrEqual(Math.ceil(took / 250) + 2);
    } finally {
      await own.close();
    }
  }, 30_000);

  it("do not make the first after a quiet time wait", async () => {
    const { hub: own, fault } = await faultyHub({ gatherMs: 3_000 });
    try {
      const stream = await opened(own, fault);
      await sleep(3_000);
      await stateEvent();
      expect((await stream.next(1_500)).events.map((event) => event.type)).toEqual(["state"]);
    } finally {
      await own.close();
    }
  }, 30_000);
});

describe("a page of the reader that keeps failing", () => {
  it("cuts every stream once failures have gone on for thirty seconds, and goes on for the new ones", async () => {
    const { hub: own, fault, lines, clock } = await faultyHub();
    try {
      const old = await opened(own, fault);
      fault.fails = states;
      await wakes(fault, 6);
      clock.at += 29_000;
      await wake(fault);
      expect((await old.next(0)).dropped).toBe(false);
      clock.at += 1_000;
      await wake(fault);
      expect((await old.next(1_000)).dropped).toBe(true);
      expect(lines.join("")).toContain('"event":"event_source_skipped","source":"states"');
      fault.fails = () => false;
      const fresh = await opened(own, fault);
      await stateEvent();
      expect(await typesOf(fresh)).toEqual(["state"]);
    } finally {
      await own.close();
    }
  });

  it("cuts a source that goes on failing again only thirty seconds later", async () => {
    const { hub: own, fault, clock } = await faultyHub();
    try {
      await opened(own, fault);
      fault.fails = states;
      await wakes(fault, 3);
      clock.at += 30_000;
      await wake(fault);
      const next = await opened(own, fault);
      await wakes(fault, 4);
      clock.at += 29_000;
      await wake(fault);
      expect((await next.next(0)).dropped).toBe(false);
      clock.at += 1_000;
      await wake(fault);
      expect((await next.next(1_000)).dropped).toBe(true);
    } finally {
      await own.close();
    }
  });
});

describe("a page of the reader that fails for a while", () => {
  it.each([
    [
      "two failures and then a good page, twice over",
      (sql: string, failed: number) => states(sql) && failed < 2,
    ],
    ["a database that answers nothing for long", () => true],
  ])("cuts nobody after %s", async (_name, broken) => {
    const { hub: own, fault } = await faultyHub();
    try {
      const stream = await opened(own, fault);
      for (let round = 0; round < 2; round += 1) {
        fault.failed = 0;
        fault.fails = (sql) => broken(sql, fault.failed);
        await wakes(fault, 4);
        fault.fails = () => false;
        await wake(fault);
      }
      expect((await stream.next(0)).dropped).toBe(false);
      await stateEvent();
      expect(await typesOf(stream)).toEqual(["state"]);
    } finally {
      await own.close();
    }
  });
});

describe("the other source of a reader whose states fail", () => {
  it("does not hold back the notifications at the looks that fail", async () => {
    const { hub: own, fault } = await faultyHub();
    try {
      const stream = await opened(own, fault);
      fault.fails = states;
      await withSystem(fx.db.pool("worker"), "ledger", (tx) =>
        tx.query("SELECT app.notice_create($1, $2, 'token_expiry', $3, 'g1:7d', '{\"days\": 7}'::jsonb)", [
          ws,
          owner,
          randomUUID(),
        ]),
      );
      expect(await typesOf(stream)).toEqual(["notice"]);
      expect(fault.failed).toBeGreaterThanOrEqual(1);
    } finally {
      await own.close();
    }
  });
});
