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
