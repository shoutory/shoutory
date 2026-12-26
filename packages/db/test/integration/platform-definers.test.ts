import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withSystem } from "../../src/context/with-system.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { planting, plantSpace, plantTarget, type Target } from "../support/outcome-seed.js";
import {
  askDeletion,
  EVERY_OUTCOME,
  type Figures,
  type Outcomes,
  type PlatformDb,
  plantDue,
  plantRevoking,
  platformDb,
  seedPlatform,
} from "../support/platform-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

const env = readTestEnv();
let db: TestDatabase;

const OUTCOMES = `SELECT workspace_id, provider_id, outcome, ended_at, commit_started_at
  FROM app.target_outcomes($2, $3, $1)`;

const DAY = 86_400_000;
const NOW = new Date();
const ago = (milliseconds: number) => new Date(NOW.getTime() - milliseconds);
const HOUR = 3_600_000;

/** One target in a workspace of its own, and what the definer says of that workspace. */
async function outcomesOf(target: Target, from = ago(DAY), to = NOW) {
  return withAdminClient(env, db.name, async (admin) => {
    let workspace = "";
    await planting(admin, async () => {
      const space = await plantSpace(admin, randomUUID());
      await plantTarget(admin, space, target);
      workspace = space.workspace;
    });
    await admin.query("SET ROLE shoutory_definer");
    const { rows } = await admin.query(OUTCOMES, [workspace, from, to]);
    return { workspace, rows };
  });
}

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

const sent = ago(HOUR);
const out = { settled: sent };
const ended = (state: string, part = 0) => ({ state, part, settled: sent });
const failedTry = { at: ago(2 * HOUR), effectAt: ago(2 * HOUR), error: "transient" };

const CASES: ReadonlyArray<readonly [string, Target, readonly string[]]> = [
  [
    "failed twice and then out",
    { operations: [{ ...out, attempts: [failedTry, failedTry, { at: sent, effectAt: sent }] }] },
    ["published"],
  ],
  ["two parts, both out", { operations: [out, { ...out, part: 1 }] }, ["published"]],
  ["one part out and a later one failed", { operations: [out, ended("failed", 1)] }, ["partly_published"]],
  [
    "one part out and a later one dropped",
    { operations: [out, ended("cancelled", 1)] },
    ["partly_published"],
  ],
  ["a thread between two parts", { schedule: "in_progress", operations: [out] }, []],
  ["held after a restore", { more: { restore_held_at: sent }, operations: [out] }, []],
  ["failed", { operations: [ended("failed")] }, ["failed"]],
  ["missed", { operations: [ended("missed")] }, ["missed"]],
  ["cancelled", { operations: [ended("cancelled")] }, []],
  ["given up after an unknown outcome", { operations: [ended("superseded_after_unknown_outcome")] }, []],
  [
    "recorded by a person",
    { operations: [{ ...out, resolutions: [{ kind: "attest_published", at: sent }] }] },
    ["recorded"],
  ],
  [
    "missed, then given a new time and sent",
    { operations: [{ state: "missed", settled: ago(3 * HOUR) }, out] },
    ["published"],
  ],
  ["failed, then edited and not yet ended again", { schedule: "draft", operations: [ended("failed")] }, []],
  [
    "published, then a removal that failed",
    { operations: [out, { ...ended("failed"), kind: "delete" }] },
    ["published"],
  ],
];

describe("the one outcome of each target", () => {
  it.each(["app", "worker"] as const)("is not for the %s role to read row by row", async (role) => {
    await expect(db.pool(role).query(OUTCOMES, [null, ago(DAY), NOW])).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("keeps to the workspace it is asked about", async () => {
    await outcomesOf({});
    const { workspace, rows } = await outcomesOf({});
    expect(rows.map((row) => [row.workspace_id, row.provider_id, row.outcome])).toEqual([
      [workspace, "fixture", "published"],
    ]);
  });

  it.each(CASES)("of a target %s", async (_title, target, outcomes) => {
    const { rows } = await outcomesOf(target);
    expect(rows.map((row) => row.outcome)).toEqual(outcomes);
  });

  // The window is `> from` and `<= to`, on the time the publish was last asked of the provider.
  const asked = ago(2 * DAY);
  const late = { operations: [{ settled: sent, attempts: [{ at: asked, effectAt: asked }] }] };
  it.each([
    ["starts at it", asked, NOW, 0],
    ["starts just before it", new Date(asked.getTime() - 1), NOW, 1],
    ["ends at it", ago(3 * DAY), asked, 1],
    ["ends just before it", ago(3 * DAY), new Date(asked.getTime() - 1), 0],
    ["holds only the later confirmation", ago(DAY), NOW, 0],
  ])("is counted by the time it was sent: a window that %s", async (_title, from, to, count) => {
    const { rows } = await outcomesOf(late, from, to);
    expect(rows).toHaveLength(count);
    for (const row of rows) expect([row.ended_at, row.commit_started_at]).toEqual([asked, asked]);
  });

  it("is counted by when it ended where its attempts are gone", async () => {
    const { rows } = await outcomesOf({ operations: [out] });
    expect(rows.map((row) => [row.ended_at, row.commit_started_at])).toEqual([[sent, null]]);
  });
});

const NONE = {
  published: 0,
  partly_published: 0,
  failed: 0,
  missed: 0,
  recorded: 0,
  success_rate: null,
};
const outcomeRow = (row: Outcomes) => [
  row.published,
  row.partly_published,
  row.failed,
  row.missed,
  row.recorded,
];

const planted = async (db: PlatformDb, targets: readonly Target[], provider = "fixture") =>
  db.plant(async (client) => {
    const space = await plantSpace(client, randomUUID(), { provider });
    for (const target of targets) await plantTarget(client, space, target);
    return space;
  });

describe("the platform's figures, each on one seeded set", () => {
  const db = platformDb();

  it("counts people, workspaces, organizations, channels, what waits, files and first posts", async () => {
    await db.admin((client) => seedPlatform(client));
    const { as_of, ...figures } = (await db.figures(7)) as Figures & { as_of: string };
    expect(Date.parse(as_of)).not.toBeNaN();
    expect(figures).toEqual({
      posts: { ...NONE, published: 1, failed: 1, success_rate: 0.5 },
      has_endings: true,
      by_network: [{ provider_id: "fixture", ...NONE, published: 1, failed: 1, success_rate: 0.5 }],
      by_origin: [{ origin: "app", ...NONE, published: 1, failed: 1, success_rate: 0.5 }],
      by_day: expect.any(Array),
      organizations: { active: 1, idle: 2 },
      // The operator, a person verified today and one twenty days ago, and two who only belong to something.
      people: { total: 5, new: 3 },
      workspaces: { total: 2, new: 1 },
      channels: { total: 3, new: 2 },
      channels_to_reconnect: 2,
      scheduled: 1,
      files: 1,
      stored_bytes: 1600,
      first_post: { organizations: 1, median_seconds: expect.closeTo(3600, -2) },
    });
    const month = await db.figures(30);
    expect([month.people, month.workspaces]).toEqual([
      { total: 5, new: 4 },
      { total: 2, new: 1 },
    ]);
    const since = await db.figures(null);
    expect([since.people, since.workspaces, since.channels, since.by_day]).toEqual([
      { total: 5, new: null },
      { total: 2, new: null },
      { total: 3, new: null },
      null,
    ]);
  });

  it.each(["app", "worker"] as const)("keeps the purged totals closed to the %s role", async (role) => {
    for (const sql of [
      "SELECT * FROM app.removed_totals",
      "INSERT INTO app.removed_totals (provider_id, origin, outcome, total) VALUES ('x', 'ui', 'failed', 1)",
      "UPDATE app.workspaces SET outcomes_counted_at = now()",
    ]) {
      await expect(db.pool(role).query(sql)).rejects.toMatchObject({ code: "42501" });
    }
  });
});

describe("the platform's figures and the health figures", () => {
  const db = platformDb();

  it("give equal totals over 7 days, network by network", async () => {
    await planted(db, [...EVERY_OUTCOME, { operations: [{ settled: ago(8 * DAY) }] }], "one");
    await planted(db, EVERY_OUTCOME.slice(2), "two");
    const now = new Date();
    const [health] = await db.rows<{ week: (Outcomes & { provider_id: string })[] }>(
      "SELECT app.publish_figures($1) -> 'week' AS week",
      [now],
    );
    const counts = (list: (Outcomes & { provider_id: string })[] | undefined) =>
      list?.map((row) => [row.provider_id, ...outcomeRow(row)]);
    const platform = counts((await db.figures(7, now)).by_network);
    expect(platform).toEqual(counts(health?.week));
    expect(platform).toEqual([
      ["one", 2, 1, 1, 1, 1],
      ["two", 0, 1, 1, 1, 1],
    ]);
  });
});

describe("how the platform's figures group what ended", () => {
  const db = platformDb();

  it.each<[string, string, readonly Target[], Partial<Outcomes>]>([
    [
      "with partly published in the rate and missed and recorded apart",
      "rate-mixed",
      EVERY_OUTCOME,
      { published: 2, partly_published: 1, failed: 1, missed: 1, recorded: 1, success_rate: 0.5 },
    ],
    [
      "with no rate where nothing was published or failed",
      "rate-none",
      [{ operations: [{ state: "missed", settled: ago(HOUR) }] }],
      { missed: 1, success_rate: null },
    ],
  ])("%s", async (_title, provider, targets, expected) => {
    await planted(db, targets, provider);
    const network = (await db.figures(7)).by_network.find((row) => row.provider_id === provider);
    expect(network).toEqual({ provider_id: provider, ...NONE, ...expected });
  });
});

describe("the origins of the platform's figures", () => {
  const db = platformDb();

  it("puts each stored origin into its group", async () => {
    const origins = ["ui", "api", "cli", "mcp", "csv", "rss", "recurrence", "evergreen"];
    // One more target for each origin than for the one before it, so that no two groups can be mistaken.
    await planted(
      db,
      origins.flatMap((origin, at) => Array.from({ length: at + 1 }, () => ({ origin }))),
    );
    const found = (await db.figures(7)).by_origin.map((row) => [row.origin, row.published]);
    expect(found).toEqual([
      ["agents", 4],
      ["api", 5],
      ["app", 1],
      ["automatic", 15],
      ["imports", 11],
    ]);
  });
});

describe("the windows of the platform's figures", () => {
  const db = platformDb();
  // Long ago and at one in the night, so that no other seed is near and a day's edge is an hour away.
  const at = new Date("2026-06-20T01:00:00Z");
  const before = (milliseconds: number) => new Date(at.getTime() - milliseconds);
  const endedAt = (settled: Date): Target => ({ operations: [{ settled, due: settled }] });

  it("counts after the start of 7 and 30 days, by the UTC day", async () => {
    await planted(db, [
      endedAt(before(7 * DAY)),
      endedAt(before(7 * DAY - 1)),
      endedAt(new Date("2026-06-19T23:59:59.999Z")),
      endedAt(new Date("2026-06-20T00:00:00.000Z")),
      { operations: [{ state: "failed", settled: at, due: at }] },
      endedAt(before(30 * DAY)),
    ]);
    const [week, month, since] = await Promise.all([7, 30, null].map((days) => db.figures(days, at)));
    expect([week?.posts.published, month?.posts.published, since?.posts.published]).toEqual([3, 4, 5]);
    expect(week?.by_day?.map((day) => [day.day, day.published, day.failed])).toEqual([
      ["2026-06-13", 1, 0],
      ["2026-06-14", 0, 0],
      ["2026-06-15", 0, 0],
      ["2026-06-16", 0, 0],
      ["2026-06-17", 0, 0],
      ["2026-06-18", 0, 0],
      ["2026-06-19", 1, 0],
      ["2026-06-20", 1, 1],
    ]);
    expect(month?.by_day).toHaveLength(31);
  });

  it("calls an organization idle where nothing of it went out in the window", async () => {
    await planted(db, [endedAt(before(10 * DAY))]);
    await planted(db, [{ operations: [{ state: "failed", settled: before(HOUR), due: before(HOUR) }] }]);
    const [week, month] = await Promise.all([7, 30].map((days) => db.figures(days, at)));
    // The first test's organization published in both windows.
    expect([week?.organizations, month?.organizations]).toEqual([
      { active: 1, idle: 2 },
      { active: 2, idle: 1 },
    ]);
  });
});

/** The totals since the start, which no purge may change. */
const sinceTotals = async (db: PlatformDb) => {
  const figures = await db.figures(null);
  return { posts: figures.posts, by_network: figures.by_network, by_origin: figures.by_origin };
};

const removed = async (db: PlatformDb) =>
  (
    await db.rows<{ total: number }>("SELECT coalesce(sum(total), 0)::int AS total FROM app.removed_totals")
  )[0]?.total;

// Calls one batch at a time and reads the totals after every one, as if the purge had stopped there.
async function purgedInBatches(db: PlatformDb, kind: "workspace" | "organization", id: string) {
  const before = await sinceTotals(db);
  const outcomes: (string | undefined)[] = [];
  do {
    outcomes.push(await db.purge(kind, id));
    expect(await sinceTotals(db), `after call ${outcomes.length}: ${outcomes.at(-1)}`).toEqual(before);
  } while (outcomes.at(-1) === "more" && outcomes.length < 200);
  return outcomes;
}

describe("what a purge removes stays in the totals since the start", () => {
  const db = platformDb();

  it("is neither lost nor doubled by a purge in batches of two, stopped after each", async () => {
    await planted(db, EVERY_OUTCOME);
    const gone = await plantDue(db, "purged", EVERY_OUTCOME);
    const outcomes = await purgedInBatches(db, "workspace", gone.workspace);
    expect(outcomes.length).toBeGreaterThan(3);
    expect(outcomes.at(-1)).toBe("purged");
    expect(await removed(db)).toBe(EVERY_OUTCOME.length);
    // Run again, as after a restore that replays the deletion: the workspace is gone and nothing is added.
    expect(await db.purge("workspace", gone.workspace)).toBe("gone");
    expect(await removed(db)).toBe(EVERY_OUTCOME.length);
  });

  it("is added once by a purge replayed on a copy taken after its first batch", async () => {
    const gone = await plantDue(db, "replayed", EVERY_OUTCOME);
    const already = (await removed(db)) ?? 0;
    const before = await sinceTotals(db);
    expect(await db.purge("workspace", gone.workspace)).toBe("more");
    expect(await sinceTotals(db)).toEqual(before);
    // The restore replays the deletion and the purge runs at once; the copy holds the mark beside the totals.
    await withSystem(db.pool("worker"), "erasure", (tx) =>
      tx.query("SELECT app.replay_mark_deletion('workspace', $1, $2, now())", [
        gone.workspace,
        Buffer.alloc(32, 1),
      ]),
    );
    expect((await purgedInBatches(db, "workspace", gone.workspace)).at(-1)).toBe("purged");
    expect(await removed(db)).toBe(already + EVERY_OUTCOME.length);
  });
});

describe("a purge beside another, of an organization, or still waiting", () => {
  const db = platformDb();

  it("is added once where two purges of one workspace run at once", async () => {
    const gone = await plantDue(db, "raced", EVERY_OUTCOME);
    const already = (await removed(db)) ?? 0;
    const job = { principalKind: "job" as const, jobPurpose: "purge" };
    const [first, second] = await Promise.all([
      openTx(db.pool("worker"), job),
      openTx(db.pool("worker"), job),
    ]);
    const { secondError } = await holdThenRace(db.rows, first, second, (client) =>
      client.query("SELECT app.purge_workspace($1, now(), 2)", [gone.workspace]),
    );
    expect(secondError).toBeUndefined();
    expect((await purgedInBatches(db, "workspace", gone.workspace)).at(-1)).toBe("purged");
    expect(await removed(db)).toBe(already + EVERY_OUTCOME.length);
  });

  it("is neither lost nor doubled by an organization's purge", async () => {
    const one = await plantDue(db, "organization-one", EVERY_OUTCOME);
    const two = await db.plant(async (client) => {
      const made = await plantSpace(client, "organization-two");
      await client.query("UPDATE app.workspaces SET organization_id = $1 WHERE id = $2", [
        one.org,
        made.workspace,
      ]);
      for (const target of EVERY_OUTCOME) await plantTarget(client, made, target);
      return made;
    });
    await askDeletion(db, two.workspace);
    await db.rows(
      "UPDATE app.organizations SET deletion_requested_at = now() - interval '31 days' WHERE id = $1",
      [one.org],
    );
    const already = (await removed(db)) ?? 0;
    expect((await purgedInBatches(db, "organization", one.org)).at(-1)).toBe("purged");
    expect(await removed(db)).toBe(already + 2 * EVERY_OUTCOME.length);
  });

  it.each<[string, Target, string]>([
    ["work that may still be with a provider", { operations: [{ state: "dispatching" }] }, ""],
    ["a token still being ended", {}, "revoking"],
  ])("adds nothing while the purge waits for %s", async (_what, target, credential) => {
    const held = await plantDue(db, `waiting-${credential}`, [target]);
    if (credential !== "") await db.plant((client) => plantRevoking(client, held));
    const already = await removed(db);
    expect(await db.purge("workspace", held.workspace)).toBe("waiting");
    expect(await removed(db)).toBe(already);
    expect(
      await db.rows("SELECT outcomes_counted_at FROM app.workspaces WHERE id = $1", [held.workspace]),
    ).toEqual([{ outcomes_counted_at: null }]);
  });
});
