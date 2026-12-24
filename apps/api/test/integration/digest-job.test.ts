import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runDigests } from "../../src/jobs/digest.js";
import { createLogger } from "../../src/logging/logger.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The digest job cuts each member's period in their own zone from the injected clock: a weekly digest ends on a Monday,
// a custom time and a custom zone move the bounds, and across the end of daylight time a period is made once for each
// local day. What each period holds is the database tests' business; here the bounds the worker hands over are read back.
const lines: string[] = [];
const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
let fx: Fixture;
let organization: string;
let founder: string;

beforeAll(async () => {
  fx = await startFixture({});
  const user = await signedUser(fx, "dig-org");
  founder = user.id;
  organization = await seedOrganization(fx, founder);
});
afterAll(() => fx.close());

interface Schedule {
  readonly frequency: "daily" | "weekly";
  readonly time: string;
  readonly zone: string | null;
}

// A workspace whose one member switched a digest group on, with the schedule given or the default one.
async function digestWorkspace(zone: string, schedule: Schedule | null): Promise<string> {
  const ws = await seedWorkspace(fx, organization);
  const member = await signedUser(fx, "dig-member");
  await addWorkspaceMember(fx, ws, member.id, "editor");
  await fx.admin(async (client) => {
    await client.query("UPDATE app.workspaces SET default_tz = $2 WHERE id = $1", [ws, zone]);
    const id = (
      await client.query("SELECT id FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
        ws,
        member.id,
      ])
    ).rows[0].id as string;
    await client.query(
      `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
       VALUES ($1, $2, 'post_failed', 'digest', true)`,
      [ws, id],
    );
    if (schedule !== null) {
      await client.query(
        `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled,
           digest_frequency, digest_local_time, digest_tz)
         VALUES ($1, $2, 'digest_schedule', 'digest', true, $3, $4::time, $5)`,
        [ws, id, schedule.frequency, schedule.time, schedule.zone],
      );
    }
  });
  return ws;
}
const tick = (now: string) => runDigests({ pool: fx.db.pool("worker"), logger, now: () => new Date(now) });
const runsOf = async (ws: string) =>
  (
    await fx.admin((client) =>
      client.query(
        `SELECT to_char(period_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"') AS start,
           to_char(period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"') AS "end"
         FROM app.digest_runs WHERE workspace_id = $1 ORDER BY period_start`,
        [ws],
      ),
    )
  ).rows as { start: string; end: string }[];

const BOUNDS = [
  [
    "weekly, which ends on the Monday of its week",
    "UTC",
    { frequency: "weekly", time: "08:00", zone: null },
    "2026-03-11T09:00:00Z",
    { start: "2026-03-02T08:00Z", end: "2026-03-09T08:00Z" },
  ],
  [
    "a custom time",
    "UTC",
    { frequency: "daily", time: "17:45", zone: null },
    "2026-03-10T20:00:00Z",
    { start: "2026-03-09T17:45Z", end: "2026-03-10T17:45Z" },
  ],
  [
    "a custom zone, which wins over the workspace's",
    "UTC",
    { frequency: "daily", time: "08:00", zone: "Asia/Riyadh" },
    "2026-03-10T09:00:00Z",
    { start: "2026-03-09T05:00Z", end: "2026-03-10T05:00Z" },
  ],
] as const;

// More members with nothing due yet than one page holds, ahead of one who is due every day.
describe("a member behind a full page of members with nothing due", () => {
  it("still gets the next day's digest", async () => {
    const ws = await seedWorkspace(fx, organization);
    await fx.admin(async (client) => {
      await client.query(
        `INSERT INTO auth."user" (name, email, email_verified)
         SELECT 'many', 'dig-many-' || i || '@example.test', true FROM generate_series(0, 200) AS i`,
      );
      // A workspace keeps exactly one Owner, so the last of them is it.
      await client.query(
        `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
         SELECT $1, u.id, (SELECT id FROM app.roles WHERE workspace_id IS NULL
           AND key = CASE WHEN u.email = 'dig-many-200@example.test' THEN 'owner' ELSE 'editor' END)
         FROM auth."user" u WHERE u.email LIKE 'dig-many-%'`,
        [ws],
      );
      await client.query(
        `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled,
           digest_frequency, digest_local_time, digest_tz)
         SELECT m.workspace_id, m.id, e.name, 'digest', true,
           CASE WHEN e.name = 'digest_schedule' THEN
             CASE WHEN u.email = 'dig-many-0@example.test' THEN 'daily' ELSE 'weekly' END END,
           CASE WHEN e.name = 'digest_schedule' THEN time '08:00' END,
           CASE WHEN e.name = 'digest_schedule' THEN 'UTC' END
         FROM app.workspace_members m JOIN auth."user" u ON u.id = m.user_id
         CROSS JOIN (VALUES ('post_failed'), ('digest_schedule')) AS e (name)
         WHERE m.workspace_id = $1 AND u.email LIKE 'dig-many-%'`,
        [ws],
      );
    });
    // A Wednesday, then the day after: several runs each, as the schedule would.
    for (const day of ["2026-03-11", "2026-03-12"]) {
      for (const minute of [0, 1, 2]) await tick(`${day}T09:0${minute}:00Z`);
    }
    const daily = await fx.admin((client) =>
      client.query(
        `SELECT 1 FROM app.digest_runs r JOIN app.workspace_members m ON m.id = r.member_id
         JOIN auth."user" u ON u.id = m.user_id WHERE u.email = 'dig-many-0@example.test'`,
      ),
    );
    expect(daily.rowCount).toBe(2);
  }, 60_000);
});

describe("a member behind a full page of members whose zone is not known", () => {
  it("gets a digest in the same run", async () => {
    const broken = await seedWorkspace(fx, organization);
    await fx.admin(async (client) => {
      await client.query(
        `INSERT INTO auth."user" (name, email, email_verified)
         SELECT 'lost', 'dig-lost-' || i || '@example.test', true FROM generate_series(1, 200) AS i`,
      );
      await client.query(
        `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
         SELECT $1, u.id, (SELECT id FROM app.roles WHERE workspace_id IS NULL
           AND key = CASE WHEN u.email = 'dig-lost-200@example.test' THEN 'owner' ELSE 'editor' END)
         FROM auth."user" u WHERE u.email LIKE 'dig-lost-%'`,
        [broken],
      );
      await client.query(
        `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled,
           digest_frequency, digest_local_time, digest_tz)
         SELECT m.workspace_id, m.id, e.name, 'digest', true,
           CASE WHEN e.name = 'digest_schedule' THEN 'daily' END,
           CASE WHEN e.name = 'digest_schedule' THEN time '08:00' END,
           CASE WHEN e.name = 'digest_schedule' THEN 'Nowhere/Lost' END
         FROM app.workspace_members m CROSS JOIN (VALUES ('post_failed'), ('digest_schedule')) AS e (name)
         WHERE m.workspace_id = $1`,
        [broken],
      );
    });
    // Added last, so this member comes after all of them.
    const ws = await digestWorkspace("UTC", null);
    await tick("2026-03-10T09:00:00Z");
    expect(await runsOf(ws)).toHaveLength(1);
  }, 60_000);
});

describe("a digest run that is stopped", () => {
  it("stops between two members, and the next run makes the second one's period", async () => {
    // The first member's zone is not known, and the line the run logs about them is where the stop comes.
    await digestWorkspace("UTC", { frequency: "daily", time: "08:00", zone: "Nowhere/Lost" });
    const ws = await digestWorkspace("UTC", null);
    const now = "2026-03-10T09:00:00Z";
    const closing = new AbortController();
    await runDigests({
      pool: fx.db.pool("worker"),
      logger: createLogger({ secrets: [], stream: { write: () => closing.abort() } }),
      now: () => new Date(now),
      closing: closing.signal,
    });
    expect([closing.signal.aborted, await runsOf(ws)]).toEqual([true, []]);
    await tick(now);
    expect(await runsOf(ws)).toHaveLength(1);
  });
});

describe("who gets a digest at all", () => {
  it("makes none for a member the server admin suspended", async () => {
    const ws = await digestWorkspace("UTC", null);
    await fx.admin((client) =>
      client.query(
        `UPDATE auth."user" SET suspended_at = now()
         WHERE id IN (SELECT user_id FROM app.workspace_members WHERE workspace_id = $1)`,
        [ws],
      ),
    );
    await tick("2026-03-10T09:00:00Z");
    expect(await runsOf(ws)).toEqual([]);
  });
});

describe("the bounds of the period the job makes", () => {
  it.each(BOUNDS)("%s, once however often the job runs", async (_name, zone, schedule, now, period) => {
    const ws = await digestWorkspace(zone, schedule);
    await tick(now);
    await tick(now);
    await tick(new Date(Date.parse(now) + 60_000).toISOString());
    expect(await runsOf(ws)).toEqual([period]);
  });

  it("makes one period for each local day of a Pacific/Chatham member across the end of daylight time", async () => {
    const ws = await digestWorkspace("Pacific/Chatham", null);
    for (let hours = 0; hours < 96; hours += 6) {
      await tick(new Date(Date.parse("2026-04-03T00:00:00Z") + hours * 3_600_000).toISOString());
    }
    const runs = await runsOf(ws);
    const lengths = runs.map((run) => (Date.parse(run.end) - Date.parse(run.start)) / 3_600_000);
    expect(new Set(runs.map((run) => run.end)).size).toBe(runs.length);
    expect(runs.length).toBeGreaterThanOrEqual(3);
    expect(lengths.filter((hoursLong) => hoursLong === 25)).toHaveLength(1);
    expect(lengths.filter((hoursLong) => hoursLong !== 24 && hoursLong !== 25)).toEqual([]);
  });
});
