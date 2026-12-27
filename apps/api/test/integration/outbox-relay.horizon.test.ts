import { randomUUID } from "node:crypto";
import {
  cloneTemplate,
  ensureOutboxLeaf,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "@shoutory/db/testing";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import {
  createOutboxRelay,
  nothingToDo,
  type OutboxHandlers,
  type OutboxRelayOptions,
} from "../../src/jobs/outbox-relay.js";
import { createLogger } from "../../src/logging/logger.js";

const env = readTestEnv();
const CANARY = "relay-canary-payload-1";

let db: TestDatabase;
const lines: string[] = [];
const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);
const plant = (type: string, payload: object = {}) =>
  admin(
    async (a) =>
      (
        await a.query(
          // xid 1 lies below any visibility horizon, so a transaction another test file holds open cannot hold the
          // rows back (the horizon itself is tested with the claim definer).
          "INSERT INTO app.outbox (id, created_at, xid, type, payload) VALUES ($1, now(), '1'::xid8, $2, $3) RETURNING id",
          [randomUUID(), type, JSON.stringify(payload)],
        )
      ).rows[0].id as string,
  );
const row = (id: string) =>
  admin(
    async (a) =>
      (await a.query("SELECT dispatched_at, claimed_until, attempts FROM app.outbox WHERE id = $1", [id]))
        .rows[0] as { dispatched_at: Date | null; claimed_until: Date | null; attempts: number },
  );
const relay = (handlers: OutboxHandlers, batch = 5, extra: Partial<OutboxRelayOptions> = {}) =>
  createOutboxRelay({ pool: db.pool("worker"), handlers, logger, batch, ...extra });
type Handler = OutboxHandlers[string];
interface Probe {
  aborted: boolean;
}

describe("the outbox relay (at least once)", () => {
  it("two relays drain the outbox and each row is delivered once", async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, () => plant("test.event")));
    const delivered = new Map<string, number>();
    const handlers: OutboxHandlers = {
      "test.event": async (event) => void delivered.set(event.id, (delivered.get(event.id) ?? 0) + 1),
    };
    const [a, b] = [relay(handlers), relay(handlers)];
    for (let round = 0; round < 10; round++) await Promise.all([a.tick(), b.tick()]);
    expect([...delivered.keys()].sort()).toEqual([...ids].sort());
    expect([...delivered.values()].every((count) => count === 1)).toBe(true);
    expect((await row(ids[0] as string)).dispatched_at).not.toBeNull();
  });
});

const throwing: OutboxHandlers = {
  "test.poison": async () => {
    throw new Error(`failed for ${CANARY}`);
  },
};
const deadAt = async (id: string) =>
  (
    await admin((a) =>
      a.query("SELECT to_jsonb(o) ->> 'dead_at' AS dead FROM app.outbox o WHERE id = $1", [id]),
    )
  ).rows[0]?.dead as string | null;

describe("the outbox relay's dead events", () => {
  // [case, the handlers, the claims that end it, the warnings that name it: a failing handler logs errors instead]
  it.each<[string, OutboxHandlers, number, number]>([
    ["has no handler", {}, 1, 1],
    ["has a handler that always throws", throwing, 5, 0],
  ])(
    "an event that %s ends dead at the cap, is counted by type and not by id, is not claimed again, and leaves outbox_lag",
    async (_name, handlers, claims, warnings) => {
      await admin((a) => a.query("DELETE FROM app.outbox"));
      const id = await plant("test.poison", { secret: CANARY });
      const before = lines.length;
      for (let claim = 1; claim <= claims; claim++) {
        expect(await deadAt(id)).toBeNull();
        await relay(handlers).tick();
        await setLease(id, "claimed_until = now() - interval '1 second'");
      }
      expect(await deadAt(id)).not.toBeNull();
      expect((await row(id)).dispatched_at).toBeNull();
      expect(await relay(handlers).tick()).toBe(0);
      expect((await row(id)).attempts).toBe(claims);
      const logged = lines.slice(before);
      const ended = logged.map((line) => JSON.parse(line)).filter((line) => line.level === "warn");
      expect(ended).toEqual(
        Array.from({ length: warnings }, () => expect.objectContaining({ type: "test.poison", count: 1 })),
      );
      expect(JSON.stringify(ended).includes(id)).toBe(false);
      expect(logged.some((line) => line.includes(CANARY))).toBe(false);
      // Just after 00:00 UTC ten minutes back is a day the template has no leaf for: that leaf is made first.
      await admin((a) => ensureOutboxLeaf(a, new Date(Date.now() - 600_000)));
      await setLease(id, "created_at = created_at - interval '10 minutes'");
      const [lag] = (await admin((a) => a.query("SELECT app.outbox_lag() AS lag"))).rows;
      expect(lag?.lag).toBe(0);
    },
  );
});

describe("the outbox relay's failures", () => {
  // Neither ends the row: its lease lapses and the lag shows it. A log line carries the type, never the payload, even
  // when the handler put the payload into its error message.
  it.each<[string, (probe: Probe) => Handler, boolean]>([
    [
      "throws, with the payload in its message",
      () => async () => {
        throw new Error(`failed for ${CANARY}`);
      },
      false,
    ],
    [
      "outlives its timeout and sees its signal abort",
      (probe) => (_event, signal) =>
        new Promise<void>((resolve) => {
          if (!signal) return resolve();
          signal.addEventListener("abort", () => {
            probe.aborted = true;
            resolve();
          });
        }),
      true,
    ],
  ])("leaves the row unmarked when its handler %s", async (_name, make, aborted) => {
    const id = await plant("test.fail", { secret: CANARY });
    const probe: Probe = { aborted: false };
    const before = lines.length;
    expect(await relay({ "test.fail": make(probe) }, 5, { handlerTimeoutMs: 50 }).tick()).toBe(0);
    const after = await row(id);
    expect(after.dispatched_at).toBeNull();
    expect(after.claimed_until).not.toBeNull();
    expect(probe.aborted).toBe(aborted);
    const logged = lines.slice(before);
    expect(logged.some((line) => line.includes("test.fail"))).toBe(true);
    expect(logged.some((line) => line.includes(CANARY))).toBe(false);
  });
});

// The worker's pool, noting each statement that marks and running `before` ahead of the first of them.
function noting(real: ReturnType<TestDatabase["pool"]>, marks: string[], before: () => Promise<unknown>) {
  return new Proxy(real, {
    get(target, key) {
      if (key !== "connect") return Reflect.get(target, key);
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(held, name) {
            const value = Reflect.get(held, name);
            if (name !== "query") return typeof value === "function" ? value.bind(held) : value;
            return async (text: string, params?: unknown[]) => {
              if (text.includes("app.outbox_mark")) {
                if (marks.length === 0) await before();
                marks.push(text);
              }
              return held.query(text, params);
            };
          },
        });
      };
    },
  });
}

describe("the events of a round that have nothing to do", () => {
  it("are marked by one statement, which leaves alone a row whose claim was lost", async () => {
    await admin((a) => a.query("DELETE FROM app.outbox"));
    const ids = [];
    for (let at = 0; at < 5; at += 1) ids.push(await plant("test.silent"));
    const lost = ids[2] as string;
    const marks: string[] = [];
    // Another claim took one row after this round's claim of it.
    const takeAway = () =>
      admin((a) => a.query("UPDATE app.outbox SET attempts = attempts + 1 WHERE id = $1", [lost]));
    const before = lines.length;
    const pool = noting(db.pool("worker"), marks, takeAway);
    const silent = createOutboxRelay({ pool, handlers: { "test.silent": nothingToDo }, logger });
    expect(await silent.tick()).toBe(4);
    expect(marks).toHaveLength(1);
    const ended = await Promise.all(ids.map(async (id) => (await row(id)).dispatched_at !== null));
    expect(ended).toEqual(ids.map((id) => id !== lost));
    const warned = lines
      .slice(before)
      .map((line) => JSON.parse(line))
      .filter((line) => line.level === "warn");
    expect(warned).toEqual([expect.objectContaining({ type: "test.silent", id: lost })]);
  });
});

describe("the outbox relay's loop", () => {
  it("stops within its bound while a handler never finishes", async () => {
    await plant("test.hang");
    let claimed = (): void => undefined;
    const taken = new Promise<void>((resolve) => {
      claimed = resolve;
    });
    const loop = relay(
      {
        "test.hang": () => {
          claimed();
          return new Promise<void>(() => undefined);
        },
      },
      5,
      { intervalMs: 5, stopTimeoutMs: 50 },
    );
    loop.start();
    await taken;
    const outcome = await Promise.race([
      loop.stop().then(() => "stopped"),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 2_000)),
    ]);
    expect(outcome).toBe("stopped");
  });

  it("starts once: a second start, or a start after stop, throws", async () => {
    const loop = relay({}, 5, { intervalMs: 60_000 });
    loop.start();
    try {
      expect(() => loop.start()).toThrow();
      await loop.stop();
      expect(() => loop.start()).toThrow();
    } finally {
      await loop.stop();
    }
  });
});

// A handler that announces it runs and then waits for its signal, recording why it aborted.
function waitsForAbort() {
  let announce = (): void => undefined;
  const running = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const seen: { reason?: string } = {};
  const handler: Handler = (_event, signal) => {
    announce();
    return new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => {
        seen.reason = (signal.reason as Error).name;
        resolve();
      });
    });
  };
  return { running, handler, seen };
}
const setLease = (id: string, sql: string) =>
  admin((c) => c.query(`UPDATE app.outbox SET ${sql} WHERE id = $1`, [id]));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the outbox relay's heartbeat", () => {
  it("keeps a long handler's claim past the lease, so another relay claims nothing", async () => {
    const id = await plant("test.long");
    const long = waitsForAbort();
    const loop = relay({ "test.long": long.handler }, 1, {
      types: ["test.long"],
      heartbeatMs: 20,
      intervalMs: 5,
    });
    loop.start();
    await long.running;
    await setLease(id, "claimed_until = now() + interval '1 second'");
    await sleep(1200);
    expect((await row(id)).claimed_until?.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(await relay({ "test.long": long.handler }, 1, { types: ["test.long"] }).tick()).toBe(0);
    await loop.stop();
    expect(long.seen.reason).toBe("RelayStopping");
    const after = (await row(id)).claimed_until;
    await sleep(100);
    expect((await row(id)).claimed_until).toEqual(after);
  });

  it("aborts the handler when a beat finds the claim lost, and leaves the row unmarked", async () => {
    const id = await plant("test.lost");
    const lost = waitsForAbort();
    const run = relay({ "test.lost": lost.handler }, 1, { types: ["test.lost"], heartbeatMs: 20 }).tick();
    await lost.running;
    await setLease(id, "attempts = attempts + 1");
    expect(await run).toBe(0);
    expect(lost.seen.reason).toBe("ClaimLost");
    expect((await row(id)).dispatched_at).toBeNull();
  });
});

describe("the outbox relay's types", () => {
  it.each([
    ["an include list delivers only its types", { types: ["test.kept"] }, ["test.kept"]],
    ["an exclude list never delivers its types", { excludeTypes: ["test.left"] }, ["test.kept"]],
  ])("%s", async (_name, filter, delivered) => {
    await admin((a) => a.query("DELETE FROM app.outbox"));
    await plant("test.kept");
    await plant("test.left");
    const seen: string[] = [];
    const record: Handler = async (event) => void seen.push(event.type);
    await relay({ "test.kept": record, "test.left": record }, 5, filter).tick();
    expect(seen).toEqual(delivered);
  });
});

const tries = async () => {
  const found = await admin((a) =>
    a.query("SELECT id, attempts, claimed_until IS NULL AS free FROM app.outbox"),
  );
  return new Map(
    (found.rows as { id: string; attempts: number; free: boolean }[]).map(({ id, ...left }) => [id, left]),
  );
};
const emptied = () => admin((a) => a.query("DELETE FROM app.outbox"));

// A handler that takes `costs` on the clock given to the relay, and counts its runs by event.
function slowHandler(costs: number) {
  let at = 0;
  const runs = new Map<string, number>();
  const handler: Handler = async (event) => {
    runs.set(event.id, (runs.get(event.id) ?? 0) + 1);
    at += costs;
  };
  return { runs, handler, now: () => at };
}

describe("the outbox relay and the tries of what it claimed", () => {
  const BEATEN = { types: ["test.slow"], handlerTimeoutMs: 30 * 60_000, heartbeatMs: 60_000 };
  // [the lane, what each handler takes, how many of three claimed events it begins]
  it.each<[string, Partial<OutboxRelayOptions>, number, number]>([
    ["that takes all other types", { excludeTypes: ["test.other"] }, 250_000, 1],
    ["with room for one more handler", { types: ["test.slow"] }, 200_000, 2],
    ["that beats its claim", BEATEN, 200_000, 2],
  ])("a lane %s gives back what it cannot begin, with its try", async (_name, lane, costs, begun) => {
    await emptied();
    const ids = await Promise.all([plant("test.slow"), plant("test.slow"), plant("test.slow")]);
    const slow = slowHandler(costs);
    expect(await relay({ "test.slow": slow.handler }, 5, { ...lane, now: slow.now }).tick()).toBe(begun);
    const left = await tries();
    for (const id of ids) {
      const ran = slow.runs.get(id) ?? 0;
      expect(left.get(id)).toEqual({ attempts: ran, free: true });
    }
    // What was given back is claimable at once.
    expect(await relay({ "test.slow": slow.handler }, 5, lane).tick()).toBe(3 - begun);
  });

  it("no event's tries exceed its handler runs under two slow relays, and none ends dead unrun", async () => {
    await emptied();
    const ids = await Promise.all(Array.from({ length: 12 }, () => plant("test.slow")));
    const slow = slowHandler(100_000);
    const make = () => relay({ "test.slow": slow.handler }, 12, { now: slow.now });
    const [a, b] = [make(), make()];
    for (let round = 0; round < 8; round++) await Promise.all([a.tick(), b.tick()]);
    const left = await tries();
    expect(ids.map((id) => [slow.runs.get(id), left.get(id)?.attempts])).toEqual(ids.map(() => [1, 1]));
    expect(await Promise.all(ids.map(deadAt))).toEqual(ids.map(() => null));
  });
});

describe("what the outbox relay gives back, and what it leaves", () => {
  // The rows these leave behind would be claimed by the tests that follow.
  afterEach(emptied);

  it("a relay that stops gives back what it has not begun", async () => {
    await emptied();
    const ids = await Promise.all([plant("test.slow"), plant("test.slow"), plant("test.slow")]);
    const ran: string[] = [];
    let stopped: Promise<void> | undefined;
    const stopping = relay({
      "test.slow": async (event) => {
        ran.push(event.id);
        stopped = stopping.stop();
      },
    });
    await stopping.tick();
    await stopped;
    expect(ran).toHaveLength(1);
    const left = await tries();
    for (const id of ids.filter((one) => one !== ran[0]))
      expect(left.get(id)).toEqual({ attempts: 0, free: true });
  });

  // [what another relay did with the second event meanwhile, what it leaves of that row]
  it.each([
    ["claimed it", "attempts = attempts + 1", { attempts: 2, free: false }],
    ["claimed it and gave it back", "claimed_until = NULL", { attempts: 1, free: true }],
  ])("leaves a row alone when another relay has %s", async (_name, theirs, after) => {
    await emptied();
    const ids = await Promise.all([plant("test.slow"), plant("test.slow")]);
    const ran: string[] = [];
    let at = 0;
    await relay(
      {
        "test.slow": async (event) => {
          ran.push(event.id);
          await setLease(ids.find((id) => id !== event.id) as string, theirs);
          at += 290_000;
        },
      },
      5,
      { now: () => at },
    ).tick();
    expect((await tries()).get(ids.find((id) => id !== ran[0]) as string)).toEqual(after);
  });
});

describe("the outbox relay's claim", () => {
  it("fences a claimer whose lease lapsed: its mark cannot end the row the new claimer holds", async () => {
    const id = await plant("test.slow");
    // Each handler announces that its claim was taken and then waits for a promise this test resolves: no timer.
    const held = () => {
      let release = (): void => undefined;
      let announce = (): void => undefined;
      const claimed = new Promise<"claimed">((resolve) => {
        announce = () => resolve("claimed");
      });
      const handler = () => {
        announce();
        return new Promise<void>((open) => {
          release = open;
        });
      };
      return { claimed, handler, release: () => release() };
    };
    const [a, b] = [held(), held()];
    const firstRun = relay({ "test.slow": a.handler }).tick();
    expect(await Promise.race([a.claimed, firstRun.then(() => "returned")])).toBe("claimed");
    // The first claimer's lease lapses (the superuser bypasses the table's row security).
    await admin((c) =>
      c.query("UPDATE app.outbox SET claimed_until = now() - interval '1 second' WHERE id = $1", [id]),
    );
    const secondRun = relay({ "test.slow": b.handler }).tick();
    expect(await Promise.race([b.claimed, secondRun.then(() => "returned")])).toBe("claimed");
    a.release();
    await firstRun;
    expect((await row(id)).dispatched_at).toBeNull();
    b.release();
    await secondRun;
    expect((await row(id)).dispatched_at).not.toBeNull();
  });
});
