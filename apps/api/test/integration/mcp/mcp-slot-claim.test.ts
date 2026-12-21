import { withKeyScope } from "@shoutory/db/context/scope";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { argsFor, call, idemKey, keyFor, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";
import { bearer, errorOf, postsPath, send } from "../../support/public-posts-world.js";

// The app's clock starts at 05:00 UTC tomorrow and runs at the real pace, so the queue's daily 09:00 slot is always
// the next one, whatever the time of day the suite runs at. The database still reads the real clock, and tomorrow's
// slot is in its future and inside the days ahead a claim may reach.
const STARTED = Date.now();
const ANCHOR = (() => {
  const day = new Date(STARTED + 86_400_000);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 5);
})();
const clock = () => ANCHOR + (Date.now() - STARTED);
const nextNine = (skip = 0): string => new Date(ANCHOR + 4 * 3_600_000 + skip * 86_400_000).toISOString();

let w: McpWorld;
let writer: string;
let queue: string;
const outbound: EgressRequest[] = [];
let shortenerDown = false;
const shortenerFetch = async (request: EgressRequest): Promise<EgressResponse> => {
  outbound.push(request);
  if (shortenerDown) return { status: 503, headers: {}, body: new TextEncoder().encode("down") };
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode(JSON.stringify({ link: "https://sho.example.test/ab12" })),
  };
};

const SHORTENER = `/api/v1/workspaces/`;
const configure = async () => {
  const done = await w.fx.request(`${SHORTENER}${w.ws}/link-shortener`, {
    method: "PUT",
    headers: { cookie: w.owner.cookie },
    body: { endpoint: "https://sho.example.test/v1/shorten", key: "slot-claim-shortener-key" },
  });
  expect(done.status).toBe(200);
};
const unconfigure = () =>
  w.fx.request(`${SHORTENER}${w.ws}/link-shortener`, {
    method: "DELETE",
    headers: { cookie: w.owner.cookie },
  });

beforeAll(async () => {
  w = await startMcpWorld({ shortenerFetch, plainLinkCounting: true, now: clock });
  writer = (await keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"])).key;
  queue = (
    await w.fx.admin((c) =>
      c.query<{ id: string }>(
        `WITH made AS (INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'slot-claim-queue', 'UTC') RETURNING id),
         linked AS (INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) SELECT $1, id, $2 FROM made),
         slots AS (INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
           SELECT $1, id, d, '09:00' FROM made, generate_series(1, 7) AS d)
         SELECT id FROM made`,
        [w.ws, w.channel],
      ),
    )
  ).rows[0]?.id as string;
}, 120_000);
afterAll(() => w.fx.close());

const draftOf = async (text: string) => {
  const made = await call(w, writer, "create_draft", {
    ...argsFor("create_draft", w.ws, w.channel),
    idempotency_key: idemKey("draft"),
    text,
  });
  const state = await call(w, writer, "get_post_status", { workspace_id: w.ws, post_id: made.data?.post_id });
  return { post: String(made.data?.post_id), version: String(state.data?.version_id) };
};
const slotArgs = (post: string) => ({
  workspace_id: w.ws,
  idempotency_key: idemKey("slot"),
  post_id: post,
  slot: "next_free",
});
const claimsOf = async (post: string) =>
  (
    await w.fx.admin((c) =>
      c.query("SELECT count(*)::int AS n FROM app.queue_slot_claims WHERE post_id = $1", [post]),
    )
  ).rows[0].n as number;
const statusOf = async (post: string) =>
  (await w.fx.admin((c) => c.query("SELECT status FROM app.posts WHERE id = $1", [post]))).rows[0]
    .status as string;
const frozenText = async (post: string) =>
  (
    await w.fx.admin((c) =>
      c.query(
        `SELECT v.snapshot -> 'resolved' -> 'variants' -> 0 ->> 'text' AS text FROM app.post_variants AS pv
           JOIN app.post_versions AS v ON v.id = pv.frozen_version_id WHERE pv.post_id = $1`,
        [post],
      ),
    )
  ).rows.map((row) => row.text as string);
const shortened = async (post: string) =>
  (
    await w.fx.admin((c) => c.query("SELECT shortened FROM app.short_links WHERE post_id = $1", [post]))
  ).rows.map((row) => row.shortened as string);

const dueOf = async (post: string) =>
  (await w.fx.admin((c) => c.query("SELECT due_at FROM app.post_variants WHERE post_id = $1", [post])))
    .rows[0]?.due_at as Date;
const queueClaims = async () =>
  (
    await w.fx.admin((c) =>
      c.query("SELECT count(*)::int AS n FROM app.queue_slot_claims WHERE queue_id = $1", [queue]),
    )
  ).rows[0].n as number;

describe("the next free slot", () => {
  it("claims the next 09:00 slot for each of two sequential schedules, names the zone, and frees it on unschedule", async () => {
    const [{ post: one }, { post: two }] = [await draftOf("first in line"), await draftOf("second in line")];
    const first = await call(w, writer, "schedule_post", slotArgs(one));
    const second = await call(w, writer, "schedule_post", slotArgs(two));
    expect([first.data?.outcome, first.data?.due_tz, second.data?.outcome]).toEqual([
      "scheduled",
      "UTC",
      "scheduled",
    ]);
    expect([(await dueOf(one)).toISOString(), (await dueOf(two)).toISOString(), await queueClaims()]).toEqual(
      [nextNine(), nextNine(1), 2],
    );
    await call(w, writer, "unschedule_post", {
      ...argsFor("unschedule_post", w.ws, w.channel),
      post_id: one,
    });
    expect(await queueClaims()).toBe(1);
  });
});

describe("a slot is claimed through the same checks as a time", () => {
  it("refuses an over-limit draft by slot exactly as by time, and claims nothing", async () => {
    const { post } = await draftOf("x".repeat(600));
    const byTime = await call(w, writer, "schedule_post", {
      ...argsFor("schedule_post", w.ws, w.channel),
      post_id: post,
    });
    const bySlot = await call(w, writer, "schedule_post", slotArgs(post));
    expect([byTime.isError, bySlot.isError, bySlot.error?.code, await claimsOf(post)]).toEqual([
      true,
      true,
      byTime.error?.code,
      0,
    ]);
    expect(await statusOf(post)).toBe("draft");
  });
});

describe("a slot is claimed in a workspace with a link shortener", () => {
  beforeAll(configure);
  afterAll(unconfigure);

  it("gives the post short links when it is scheduled by slot, for a key and for a create_posts row", async () => {
    outbound.length = 0;
    const { post } = await draftOf("read https://news.example.test/a/long-article-by-slot now");
    const viaTool = await call(w, writer, "schedule_post", slotArgs(post));
    const row = await call(w, writer, "create_posts", {
      ...argsFor("create_posts", w.ws, w.channel),
      idempotency_key: idemKey("bulk"),
      rows: [
        {
          channel_ids: [w.channel],
          text: "see https://news.example.test/b/long-article-by-row",
          slot: "next_free",
        },
      ],
    });
    const rowPost = String((row.data?.rows ?? [])[0]?.post_id);
    expect([viaTool.data?.outcome, await shortened(post), await shortened(rowPost)]).toEqual([
      "scheduled",
      ["https://sho.example.test/ab12"],
      ["https://sho.example.test/ab12"],
    ]);
    expect(await frozenText(post)).toEqual(["read https://sho.example.test/ab12 now"]);
  });

  it("gives the post short links when a key schedules it through the REST route", async () => {
    const { post } = await draftOf("read https://news.example.test/c/long-article-by-rest now");
    const answer = await send(w, "POST", postsPath(w.ws, `/${post}/schedule`), {
      headers: { ...bearer(writer), "idempotency-key": idemKey("rest") },
      body: { local_due: "2099-01-05T09:00", due_tz: "UTC" },
    });
    expect([answer.status, await shortened(post)]).toEqual([200, ["https://sho.example.test/ab12"]]);
  });
});

describe("a schedule in a workspace whose link shortener is down", () => {
  beforeAll(configure);
  afterAll(unconfigure);

  it("answers scheduled with the shortener's warning, by slot, by time and in a row", async () => {
    shortenerDown = true;
    try {
      const bySlot = await draftOf("read https://news.example.test/d/long-article-down-slot now");
      const byTime = await draftOf("read https://news.example.test/e/long-article-down-time now");
      const slotted = await call(w, writer, "schedule_post", slotArgs(bySlot.post));
      const timed = await call(w, writer, "schedule_post", {
        ...argsFor("schedule_post", w.ws, w.channel),
        idempotency_key: idemKey("time"),
        post_id: byTime.post,
      });
      const row = await call(w, writer, "create_posts", {
        ...argsFor("create_posts", w.ws, w.channel),
        idempotency_key: idemKey("bulk"),
        rows: [
          {
            channel_ids: [w.channel],
            text: "see https://news.example.test/f/long-article-down-row",
            slot: "next_free",
          },
        ],
      });
      const warning = [expect.objectContaining({ reason: "shortener_failed", count: 1 })];
      expect([
        slotted.data?.outcome,
        slotted.data?.warnings,
        timed.data?.outcome,
        timed.data?.warnings,
        row.data?.rows?.[0]?.outcome,
        row.data?.rows?.[0]?.warnings,
      ]).toEqual(["scheduled", warning, "scheduled", warning, "scheduled", warning]);
    } finally {
      shortenerDown = false;
    }
  });
});

describe("a slot claim leaves an audit row, as the web route does", () => {
  it("writes post.queued with the queue, the slot and the request id", async () => {
    const { post } = await draftOf("audited slot");
    const done = await call(w, writer, "schedule_post", slotArgs(post));
    const row = (
      await w.fx.admin((c) =>
        c.query(
          "SELECT request_id, ip_hmac, metadata FROM app.audit_logs WHERE action = 'post.queued' AND resource_id = $1",
          [post],
        ),
      )
    ).rows;
    const claimed = (
      await w.fx.admin((c) => c.query("SELECT slot_at FROM app.queue_slot_claims WHERE post_id = $1", [post]))
    ).rows[0]?.slot_at as Date;
    expect([done.data?.outcome, row.length, row[0]?.metadata.queue_id, row[0]?.metadata.slot_at]).toEqual([
      "scheduled",
      1,
      queue,
      claimed.toISOString().replace(".000Z", "Z"),
    ]);
    expect([Boolean(row[0]?.request_id), Buffer.isBuffer(row[0]?.ip_hmac)]).toEqual([true, true]);
  });
});

describe("the definer's own tier check", () => {
  const soon = () => {
    const day = new Date(Date.now() + 45 * 86_400_000);
    return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 9));
  };
  const setRole = (role: string) =>
    w.fx.admin((c) =>
      c.query(
        `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = $3)
          WHERE workspace_id = $1 AND user_id = $2`,
        [w.ws, w.admin.id, role],
      ),
    );
  const allocate = async (role: string) => {
    const { post, version } = await draftOf(`tier ${idemKey("t")}`);
    const key = await keyFor(w, ["posts:read", "posts:schedule"], { creator: w.admin });
    await setRole(role);
    try {
      const done = await withKeyScope(
        w.fx.db.pool("app"),
        { kind: "api_key", keyId: key.id, scopes: ["posts:read", "posts:schedule"] },
        { target: w.ws, write: true },
        (tx) =>
          tx.query(
            "SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'slot', $4::timestamptz[], 0, $5, NULL, NULL, NULL, NULL)",
            [w.ws, queue, post, [soon()], version],
          ),
      );
      return { outcome: done.ok ? "done" : done.denial, claims: await claimsOf(post) };
    } catch (error) {
      return {
        outcome: /refused/.test(String(error)) ? "refused" : String(error),
        claims: await claimsOf(post),
      };
    } finally {
      await setRole("admin");
    }
  };

  it.each([
    ["a viewer", "viewer", { outcome: "refused", claims: 0 }],
    ["an admin", "admin", { outcome: "done", claims: 1 }],
  ])("is called as a key whose creator is %s", async (_who, role, expected) => {
    expect(await allocate(role)).toEqual(expected);
  });

  it("refuses schedule_post by slot through the tool for a key whose creator became a viewer", async () => {
    const { post } = await draftOf(`tool tier ${idemKey("t")}`);
    const key = await keyFor(w, ["posts:read", "posts:schedule"], { creator: w.admin });
    await setRole("viewer");
    try {
      const answer = await call(w, key.key, "schedule_post", slotArgs(post));
      expect([answer.isError, await claimsOf(post)]).toEqual([true, 0]);
    } finally {
      await setRole("admin");
    }
  });
});
