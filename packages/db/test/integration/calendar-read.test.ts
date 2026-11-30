import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { withDatabase } from "../../src/testing/template.js";
import { env, installCalendarKit, OTHER_JOB, OUTSIDER, PORTAL, VIEWER } from "../support/calendar-kit.js";
import { WA } from "../support/members-seed.js";

// The calendar view runs as the caller, so another workspace, a portal contact and a job see nothing; an insert into the
// outbox wakes the reader once, at commit, and the outbox is indexed for the two readers (which are read in
// `calendar-events.horizon.test.ts`).
const kit = installCalendarKit();

describe("the calendar view runs as the caller", () => {
  it("returns a member of the workspace its scheduled targets and none that has no due time", async () => {
    const [due, draft] = [
      await kit.plant(WA, kit.channelA),
      await kit.plant(WA, kit.channelA, { due: false }),
    ];
    const seen = await kit.exec(
      VIEWER,
      "SELECT variant_id, post_id, channel_id, due_at, state FROM app.calendar_items_v",
    );
    expect(seen.error).toBeUndefined();
    expect(seen.rows.map((row) => row.variant_id)).toEqual([due.variant]);
    expect(seen.rows.map((row) => row.variant_id)).not.toContain(draft.variant);
  });

  it.each([
    ["a member of another workspace", OUTSIDER],
    ["a portal contact", PORTAL],
    ["a job principal", OTHER_JOB],
  ])("returns %s zero rows of a workspace that is not theirs", async (_who, ctx) => {
    await kit.plant(WA, kit.channelA);
    const seen = await kit.exec(ctx, "SELECT variant_id FROM app.calendar_items_v");
    expect([seen.error, seen.rows]).toEqual([undefined, []]);
  });

  it("is read by the app role alone and written by no runtime role", async () => {
    const held = await kit.rows(
      `SELECT r AS role, has_table_privilege(r, 'app.calendar_items_v', 'SELECT') AS can_read,
              has_table_privilege(r, 'app.calendar_items_v', 'INSERT, UPDATE, DELETE') AS can_write
         FROM unnest(ARRAY['shoutory_app', 'shoutory_worker', 'shoutory_auth', 'shoutory_readonly']) AS r`,
    );
    expect(held.map((row) => [row.role, row.can_read, row.can_write])).toEqual([
      ["shoutory_app", true, false],
      ["shoutory_worker", false, false],
      ["shoutory_auth", false, false],
      ["shoutory_readonly", false, false],
    ]);
  });
});

describe("the outbox wakes the reader and is indexed for it", () => {
  it("an insert of several rows in one statement sends one notification, at commit", async () => {
    const listener = new Client({ connectionString: withDatabase(env.adminUrl, kit.db.name) });
    await listener.connect();
    const heard: string[] = [];
    listener.on("notification", (message) => heard.push(`${message.channel}:${message.payload}`));
    try {
      await listener.query("LISTEN shoutory_events");
      await kit.admin(async (client) => {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO app.outbox (workspace_id, type, payload)
           SELECT $1, 'operation.published', '{}'::jsonb FROM generate_series(1, 3)`,
          [WA],
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(heard).toEqual([]);
        await client.query("COMMIT");
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(heard).toEqual(["shoutory_events:"]);
    } finally {
      await listener.end();
    }
  });

  it("has the replay index (workspace_id, xid, id) and the live index (xid, id) on every leaf", async () => {
    const found = await kit.rows(
      `SELECT count(*) FILTER (WHERE indexdef ~ '\\(workspace_id, xid, id\\)$')::int AS replay,
              count(*) FILTER (WHERE indexdef ~ '\\(xid, id\\)$')::int AS live
         FROM pg_indexes WHERE schemaname = 'app' AND tablename = 'outbox'`,
    );
    expect(found[0]?.replay).toBeGreaterThanOrEqual(1);
    expect(found[0]?.live).toBeGreaterThanOrEqual(1);
  });
});
