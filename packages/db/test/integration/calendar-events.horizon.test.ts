import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { withDatabase } from "../../src/testing/template.js";
import {
  AFTER,
  AFTER_HORIZON,
  type Answer,
  env,
  installCalendarKit,
  NIL,
  OTHER_JOB,
  OUTSIDER,
  PORTAL,
  READER,
  SINCE,
  SINCE_HORIZON,
  VIEWER,
} from "../support/calendar-kit.js";
import { WA, WB } from "../support/members-seed.js";

// The two outbox readers answer operation events only, never another workspace's, never a deleted post's, and a cursor
// below the visibility horizon never skips or repeats a row. The horizon is the oldest open transaction of the whole
// cluster, so this file runs alone, as the other files that read it do.
const kit = installCalendarKit();
// The oldest xid the outbox holds: the oldest cursor a replay may start from.
const floor = async () => String((await kit.rows("SELECT min(xid)::text AS m FROM app.outbox"))[0]?.m);

describe("the readers never return a deleted post", () => {
  it("calendar_events_after never returns the event of a deleted post", async () => {
    const { gone } = await kit.plantFeed();
    const seen = await kit.exec(VIEWER, AFTER, [WA, await floor(), NIL, 100]);
    expect(seen.error).toBeUndefined();
    expect(seen.rows.length).toBeGreaterThan(0);
    expect(seen.rows.map((row) => row.post_id)).not.toContain(gone.post);
  });
});

describe("the two outbox readers", () => {
  it("calendar_events_after answers a member the operation events of its workspace with their post and variant", async () => {
    const { mine } = await kit.plantFeed();
    const seen = await kit.exec(VIEWER, AFTER, [WA, await floor(), NIL, 100]);
    expect(seen.error).toBeUndefined();
    expect(seen.rows.map((row) => [row.type, row.post_id, row.variant_id])).toEqual([
      ["operation.published", mine.post, mine.variant],
    ]);
  });

  it.each([
    ["a member of another workspace", OUTSIDER],
    ["a portal contact", PORTAL],
    ["a job principal", READER],
  ])("calendar_events_after refuses %s with 42501", async (_who, ctx) => {
    await kit.plantFeed();
    expect((await kit.exec(ctx, AFTER, [WA, "0", NIL, 100])).error?.code).toBe("42501");
  });

  it("calendar_events_after refuses a limit outside 1 to 500", async () => {
    expect((await kit.exec(VIEWER, AFTER, [WA, "0", NIL, 501])).error?.code).toBe("22023");
  });

  it("calendar_events_since answers the central reader the events of every workspace, never media or a deleted post", async () => {
    const { mine, theirs } = await kit.plantFeed();
    const seen = await kit.exec(READER, SINCE, ["0", NIL, 100]);
    expect(seen.error).toBeUndefined();
    expect(seen.rows.map((row) => row.post_id).sort()).toEqual([mine.post, theirs.post].sort());
  });
});

describe("the floor of a replay and the horizon of an answer", () => {
  it.each([
    ["an old cursor", "1"],
    ["a zero cursor", "0"],
  ])(
    "calendar_events_after refuses %s, below the oldest row of the whole outbox (SH410)",
    async (_what, xid) => {
      await kit.plantFeed();
      const old = await kit.exec(VIEWER, AFTER, [WA, xid, NIL, 100]);
      expect([old.error?.code, old.error?.message]).toEqual(["SH410", "calendar: cursor_expired"]);
      expect((await kit.exec(VIEWER, AFTER, [WA, await floor(), NIL, 100])).error).toBeUndefined();
    },
  );

  it("calendar_events_after expires a cursor of a workspace with no retained rows when another workspace holds newer ones", async () => {
    const theirs = await kit.plant(WB, kit.channelB);
    await kit.event(WB, "operation.published", theirs);
    const old = await kit.exec(VIEWER, AFTER, [WA, "1", NIL, 100]);
    expect(old.error?.code).toBe("SH410");
    expect((await kit.exec(VIEWER, AFTER, [WA, await floor(), NIL, 100])).error).toBeUndefined();
  });

  it.each([
    ["calendar_events_after", AFTER_HORIZON, (xid: string) => [WA, xid, NIL, 100]],
    ["calendar_events_since", SINCE_HORIZON, (xid: string) => [xid, NIL, 100]],
  ])(
    "%s ends every answer with the visibility horizon, also when no event matches",
    async (_name, sql, args) => {
      await kit.event(WA, "media.uploaded", null);
      // Transaction ids are cluster-wide and the horizon only moves forward as other databases' transactions end, so the
      // answer's horizon lies between what the cluster showed before the call and after it, never exactly one reading.
      const horizonNow = async () =>
        BigInt(String((await kit.rows("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS h"))[0]?.h));
      const before = await horizonNow();
      const seen = await kit.exec(sql === AFTER_HORIZON ? VIEWER : READER, sql, args(await floor()));
      const after = await horizonNow();
      expect(seen.rows).toHaveLength(1);
      const answered = BigInt(String(seen.rows[0]?.horizon));
      expect([before <= answered, answered <= after]).toEqual([true, true]);
    },
  );

  it.each([
    ["a member", VIEWER],
    ["a portal contact", PORTAL],
    ["a job of another purpose", OTHER_JOB],
  ])("calendar_events_since refuses %s with 42501", async (_who, ctx) => {
    await kit.plantFeed();
    expect((await kit.exec(ctx, SINCE, ["0", NIL, 100])).error?.code).toBe("42501");
  });
});

describe("the cursor never skips or repeats a row", () => {
  it("a row committed late with a lower id is not skipped: the reader holds back until it can be sure", async () => {
    const [first, second] = [await kit.plant(WA, kit.channelA), await kit.plant(WA, kit.channelA)];
    const slow = new Client({ connectionString: withDatabase(env.adminUrl, kit.db.name) });
    await slow.connect();
    try {
      await slow.query("BEGIN");
      await slow.query(
        `INSERT INTO app.outbox (workspace_id, type, payload) VALUES ($1, 'operation.published', $2::jsonb)`,
        [WA, JSON.stringify({ operation_id: first.op })],
      );
      await kit.event(WA, "operation.published", second);
      expect((await kit.exec(READER, SINCE, ["0", NIL, 100])).rows).toEqual([]);
      await slow.query("COMMIT");
    } finally {
      await slow.end();
    }
    const after: Answer = await kit.exec(READER, SINCE, ["0", NIL, 100]);
    expect(after.rows.map((row) => row.post_id)).toEqual([first.post, second.post]);
  });

  it("a page boundary inside one transaction continues from the cursor and repeats none", async () => {
    const planted = [
      await kit.plant(WA, kit.channelA),
      await kit.plant(WA, kit.channelA),
      await kit.plant(WA, kit.channelA),
    ];
    await kit.admin(async (client) => {
      await client.query("BEGIN");
      for (const one of planted) {
        await client.query(
          `INSERT INTO app.outbox (workspace_id, type, payload) VALUES ($1, 'operation.published', $2::jsonb)`,
          [WA, JSON.stringify({ operation_id: one.op })],
        );
      }
      await client.query("COMMIT");
    });
    const page = async (xid: string, id: string) => (await kit.exec(VIEWER, AFTER, [WA, xid, id, 2])).rows;
    const first = await page(await floor(), NIL);
    const last = first.at(-1) as Record<string, unknown>;
    const second = await page(String(last.xid), String(last.id));
    const seen = [...first, ...second].map((row) => row.post_id);
    expect(first).toHaveLength(2);
    expect(seen.sort()).toEqual(planted.map((one) => one.post).sort());
    expect(new Set(seen).size).toBe(3);
  });
});

const rescheduled = (workspace: string, variant: unknown) =>
  kit.rows(
    "INSERT INTO app.outbox (workspace_id, type, payload) VALUES ($1, 'post.rescheduled', $2::jsonb) RETURNING id",
    [workspace, JSON.stringify({ variant_id: variant })],
  );
// The target is scheduled again after a cancelled operation, as a move leaves it.
async function movedTarget() {
  const planted = await kit.plant(WA, kit.channelA);
  await kit.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.operations SET state = 'cancelled' WHERE id = $1", [planted.op]);
    await client.query("COMMIT");
  });
  return planted;
}

describe("the readers deliver a move of a target's time", () => {
  it.each([
    ["calendar_events_after", VIEWER, AFTER, (xid: string) => [WA, xid, NIL, 100]],
    ["calendar_events_since", READER, SINCE, (xid: string) => [xid, NIL, 100]],
  ])(
    "%s delivers post.rescheduled by its variant, with the state the calendar shows",
    async (_name, ctx, sql, args) => {
      const moved = await movedTarget();
      await rescheduled(WA, moved.variant);
      const seen = await kit.exec(ctx, sql, args(await floor()));
      expect(seen.error).toBeUndefined();
      expect(seen.rows.map((row) => [row.type, row.post_id, row.variant_id, row.state])).toEqual([
        ["post.rescheduled", moved.post, moved.variant, "scheduled"],
      ]);
    },
  );

  it("neither reader delivers a post.rescheduled event whose variant is not a uuid, or belongs to another workspace", async () => {
    const theirs = await kit.plant(WB, kit.channelB);
    await rescheduled(WA, theirs.variant);
    await rescheduled(WA, "not-a-uuid");
    await rescheduled(WA, null);
    expect((await kit.exec(VIEWER, AFTER, [WA, await floor(), NIL, 100])).rows).toEqual([]);
    expect((await kit.exec(READER, SINCE, [await floor(), NIL, 100])).rows).toEqual([]);
  });
});

describe("the readers deliver the outcome of an edit or a delete of a published post", () => {
  it.each(["post.edit_published", "post.edit_failed", "post.deleted", "post.delete_failed"])(
    "%s reaches both readers with its post and variant",
    async (type) => {
      const planted = await kit.plant(WA, kit.channelA);
      await kit.event(WA, type, planted);
      const after = await kit.exec(VIEWER, AFTER, [WA, await floor(), NIL, 100]);
      const since = await kit.exec(READER, SINCE, [await floor(), NIL, 100]);
      const expected = [[type, planted.post, planted.variant]];
      for (const seen of [after, since])
        expect(seen.rows.map((row) => [row.type, row.post_id, row.variant_id])).toEqual(expected);
    },
  );
});

describe("the calendar's view of a moved target", () => {
  it("calendar_items_v shows scheduled while the target is scheduled, whatever an earlier operation ended as", async () => {
    const moved = await movedTarget();
    const seen = await kit.exec(VIEWER, "SELECT state FROM app.calendar_items_v WHERE variant_id = $1", [
      moved.variant,
    ]);
    expect(seen.rows).toEqual([{ state: "scheduled" }]);
  });

  it("calendar_items_v shows the operation in flight, else the root publish operation", async () => {
    const planted = await kit.plant(WA, kit.channelA);
    const factsOf = async () =>
      (
        await kit.exec(
          VIEWER,
          "SELECT operation_state, operation_effect FROM app.calendar_items_v WHERE variant_id = $1",
          [planted.variant],
        )
      ).rows;
    expect(await factsOf()).toEqual([{ operation_state: "published", operation_effect: "confirmed" }]);
    await kit.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state, effect,
           fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at, lateness_deadline)
         VALUES ($1, $2, $3, 'calendar-floor', 'publish.calendar-floor', 'delete', 0, 'pending', 'none', 1, 'S',
           gen_random_uuid()::text, $4, 60, now(), now(), now() + interval '2 hours')`,
        [WA, planted.variant, kit.channelA, planted.post],
      );
      await client.query("COMMIT");
    });
    expect(await factsOf()).toEqual([{ operation_state: "pending", operation_effect: "none" }]);
    await kit.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        "UPDATE app.operations SET state = 'cancelled' WHERE kind = 'delete' AND variant_id = $1",
        [planted.variant],
      );
      await client.query("COMMIT");
    });
    expect(await factsOf()).toEqual([{ operation_state: "published", operation_effect: "confirmed" }]);
  });
});
