import { describe, expect, it } from "vitest";
import { type GrowFigures, growOf, type Minute, type Reason, type StepId, type Tight } from "./grow.js";

const QUIET = [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0];
const SLOW = [0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0];

/** `count` minutes of one copy, each with this share of its processors used and these answer times. */
const minutes = (count: number, cpu: number | null, bands = QUIET): Minute[] =>
  Array.from({ length: count }, (_, at) => ({ minute: `2026-12-25T10:${10 + at}:00Z`, cpu, bands }));

const copy = (role: string, quarter: Minute[] = []) => ({ role, quarter });

// What Shoutory's own copies can hold together: api 21, worker 54, all 75.
const HELD: Record<string, number> = { api: 21, worker: 54, all: 75 };

function figures(change: Partial<GrowFigures> = {}): GrowFigures {
  const copies = change.copies === undefined ? [copy("all")] : change.copies;
  const own = (copies ?? []).reduce((sum, { role }) => sum + (HELD[role] ?? 0), 0);
  return {
    copies,
    database: { max: 197, own, other: 0 },
    causes: [],
    unavailable: [],
    compose: true,
    storage: { driver: "fs" },
    ...change,
  };
}

const stepOf = (given: GrowFigures, id: StepId) => growOf(given).steps.find(({ step }) => step === id);

type Room = [string, number, string[], { own?: number; other?: number }, number, Reason | null];
const ROOM: Room[] = [
  ["100 connections and one copy of everything", 97, ["all"], {}, 22, "no_room"],
  ["100 connections and the web copy alone", 97, ["api"], {}, 76, null],
  ["200 connections and one copy of everything", 197, ["all"], {}, 122, null],
  ["200 connections and one worker already", 197, ["all", "worker"], {}, 68, null],
  ["200 connections and two workers already", 197, ["all", "worker", "worker"], {}, 14, "no_room"],
  ["other programs hold 80", 197, ["all"], { other: 80 }, 42, "no_room"],
  ["a copy that is gone still holds 70 sessions", 197, ["all"], { own: 145 }, 52, "no_room"],
  ["our own sessions are fewer than the ceilings", 197, ["all"], { own: 10 }, 122, null],
];

describe("whether another worker fits", () => {
  it.each(ROOM)("with %s", (_title, max, roles, held, free, blocked) => {
    const copies = roles.map((role) => copy(role));
    const own = roles.reduce((sum, role) => sum + (HELD[role] ?? 0), 0);
    const given = figures({ copies, database: { max, own: held.own ?? own, other: held.other ?? 0 } });
    expect(growOf(given).connections).toEqual({ needed: 54, free });
    const workers = roles.filter((role) => role === "worker").length;
    expect(stepOf(given, "worker")).toEqual({
      step: "worker",
      stops: false,
      now: workers,
      // Workers of other machines are counted too, so a number holds only for the first one.
      env: blocked === null && workers === 0 ? ["SHOUTORY_WORKERS=1"] : null,
      blocked,
    });
  });

  it.each([
    ["the database does not say whose its sessions are", { database: { max: 197, own: null, other: null } }],
    ["the database could not be read", { database: null }],
    ["the copies could not be read", { copies: null }],
  ])("is not known where %s, and no line is given", (_title, change) => {
    const given = figures(change);
    expect(growOf(given).connections.free).toBeNull();
    expect(stepOf(given, "worker")).toMatchObject({ env: null, blocked: "room_unknown" });
  });
});

const lag = ["job_lag"];
type Spot = [string, Partial<GrowFigures>, Tight];
const SPOTS: Spot[] = [
  ["nothing is named", {}, "none"],
  ["the causes could not be worked out", { causes: null }, "unknown"],
  ["the disk could not be checked", { unavailable: ["storage_low"] }, "unknown"],
  [
    "the disk could not be checked and memory is short",
    { causes: ["memory_high"], unavailable: ["storage_low"] },
    "memory",
  ],
  ["a cause no step answers could not be checked", { unavailable: ["network_failing"] }, "none"],
  ["connections and memory are both short", { causes: ["memory_high", "connections_high"] }, "connections"],
  ["a server is short of memory", { causes: ["storage_low", "memory_high"] }, "memory"],
  ["the disk is nearly full", { causes: ["storage_low", "job_lag"] }, "storage"],
  [
    "jobs are late and the worker is busy",
    { causes: lag, copies: [copy("worker", minutes(10, 0.9))] },
    "worker_busy",
  ],
  [
    "jobs are late and the worker is idle",
    { causes: lag, copies: [copy("worker", minutes(10, 0.2))] },
    "waiting_elsewhere",
  ],
  [
    "jobs are late and nine minutes are known",
    { causes: lag, copies: [copy("worker", minutes(9, 0.9))] },
    "jobs_late",
  ],
  [
    "jobs are late on a host with no processor figure",
    { causes: lag, copies: [copy("all", minutes(15, null))] },
    "jobs_late",
  ],
  [
    "answers are slow and the web copy is busy",
    { copies: [copy("api", minutes(10, 0.9, SLOW))] },
    "web_busy",
  ],
  ["answers are slow and the web copy is idle", { copies: [copy("api", minutes(10, 0.2, SLOW))] }, "none"],
  ["answers are quick and the web copy is busy", { copies: [copy("api", minutes(10, 0.9))] }, "none"],
  ["answers were slow for nine minutes", { copies: [copy("api", minutes(9, 0.9, SLOW))] }, "none"],
  ["only a busy worker reports answer times", { copies: [copy("worker", minutes(10, 0.9, SLOW))] }, "none"],
];

describe("the tight spot", () => {
  it.each(SPOTS)("when %s", (_title, change, tight) => {
    expect(growOf(figures(change)).tight).toBe(tight);
  });

  it("counts minutes, not rows: two copies over the same five minutes are five", () => {
    const busy = copy("worker", minutes(5, 0.9));
    expect(growOf(figures({ causes: lag, copies: [busy, busy] })).tight).toBe("jobs_late");
  });
});

describe("the steps", () => {
  it("say of each whether it stops the service", () => {
    expect(growOf(figures()).steps.map(({ step, stops }) => [step, stops])).toEqual([
      ["worker", false],
      ["web", false],
      ["machine", true],
      ["connections", true],
      ["database", true],
      ["s3", true],
    ]);
  });

  it("without the compose marker give no line at all, and still name what is needed", () => {
    const { compose, steps, connections } = growOf(figures({ compose: false }));
    expect({ compose, free: connections.free }).toEqual({ compose: false, free: 122 });
    expect(steps).toHaveLength(6);
    expect(steps.filter(({ env }) => env !== null)).toEqual([]);
  });

  it.each([
    [97, "SHOUTORY_MAX_CONNECTIONS=200"],
    [197, "SHOUTORY_MAX_CONNECTIONS=300"],
  ])("offer more than %i usable connections", (max, line) => {
    const given = figures({ database: { max, own: 75, other: 0 } });
    expect(stepOf(given, "connections")).toMatchObject({ now: max, env: [line], blocked: null });
  });

  // The restore records move with the files, so no line is given: the guide holds the order.
  it.each([
    ["on this disk", "fs", null],
    ["in a bucket already", "s3", "already"],
  ] as const)("give no line for S3 where files are %s", (_title, driver, blocked) => {
    expect(stepOf(figures({ storage: { driver } }), "s3")).toMatchObject({ env: null, blocked });
  });

  it("leave another web copy to the operator's own balancer", () => {
    expect(stepOf(figures(), "web")).toMatchObject({ now: 1, env: null, blocked: "needs_balancer" });
  });
});
