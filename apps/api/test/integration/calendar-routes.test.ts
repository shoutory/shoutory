import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOLD_REASON } from "../../src/posts/page.js";
import { ahead } from "../support/ahead.js";
import { plantMany, plantTarget } from "../support/calendar-plant.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The calendar range read: who may call it, and that a filter naming something the caller cannot see matches nothing,
// which is not the same as no filter, so a filter cannot be used to find out that something exists.
type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
let other: string;
let channel: string;
let otherChannel: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const base = (workspace: string) => `/api/v1/workspaces/${workspace}/calendar`;
const range = () => {
  const from = new Date(Date.now() - 86_400_000).toISOString();
  const to = new Date(Date.now() + 7 * 86_400_000).toISOString();
  return `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
};
const read = (who: User, query = "", workspace = ws) =>
  fx.request(`${base(workspace)}?${range()}${query}`, { headers: { cookie: who.cookie } });
const itemsOf = async (answer: Response) =>
  ((await answer.json()) as { data: { items: { variant_id: string; post_id: string }[] } }).data.items;

beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "cal-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seat of ["owner", "editor", "viewer"] as const) {
    users[seat] = await signedUser(fx, `cal-${seat}`);
    await addWorkspaceMember(fx, ws, user(seat).id, seat);
  }
  users.foreign = await signedUser(fx, "cal-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "cal-c1", "fixture_oauth");
  otherChannel = await seedChannel(fx, other, "connected", "cal-c2", "fixture_oauth");
});
afterAll(() => fx.close());

describe("who may read the calendar", () => {
  it("a Viewer reads it, and a caller of another workspace gets not_found", async () => {
    const mine = await plantTarget(fx, ws, channel, user("owner").id);
    const viewer = await read(user("viewer"));
    expect(viewer.status).toBe(200);
    expect((await itemsOf(viewer)).map((item) => item.variant_id)).toContain(mine.variant);
    const foreign = await read(user("foreign"));
    expect([foreign.status, ((await foreign.json()) as { error: { code: string } }).error.code]).toEqual([
      404,
      "not_found",
    ]);
  });

  it("never lists a target of another workspace, even for a range that holds one", async () => {
    const theirs = await plantTarget(fx, other, otherChannel, user("foreign").id);
    const seen = await itemsOf(await read(user("viewer")));
    expect(seen.map((item) => item.variant_id)).not.toContain(theirs.variant);
  });
});

describe("the actions the server allows", () => {
  type Item = { variant_id: string; actions: string[]; move_reason: string | null };
  const itemOf = async (who: User, variant: string) =>
    ((await (await read(who)).json()) as { data: { items: Item[] } }).data.items.find(
      (item) => item.variant_id === variant,
    );

  it("a Viewer's item carries no move action and no action at all", async () => {
    const planted = await plantTarget(fx, ws, channel, user("owner").id, {
      opState: "pending",
      effect: "none",
    });
    const item = await itemOf(user("viewer"), planted.variant);
    expect([item?.actions]).toEqual([[]]);
  });

  it.each([
    ["an Editor's scheduled item may move", { opState: "pending", effect: "none" }, true, null],
    [
      "a published item refuses with post_published",
      { scheduleState: "settled", opState: "published", effect: "confirmed" },
      false,
      "post_published",
    ],
    [
      "an item in flight refuses with post_in_flight",
      { scheduleState: "in_progress", opState: "dispatching", effect: "possible" },
      false,
      "post_in_flight",
    ],
    [
      "an item of unknown outcome refuses with post_unknown_state",
      { scheduleState: "in_progress", opState: "unknown_external_state", effect: "possible" },
      false,
      "post_unknown_state",
    ],
    [
      "a delete that ended unverified offers nothing to resolve",
      { scheduleState: "settled", opState: "unverified", opKind: "delete", effect: "possible" },
      false,
      "post_unknown_state",
    ],
  ])("%s", async (_what, over, may, reason) => {
    // The reader is the author, so whatever the operation leaves to resolve is offered to them.
    const planted = await plantTarget(fx, ws, channel, user("editor").id, over);
    const item = await itemOf(user("editor"), planted.variant);
    expect([item?.actions.includes("move"), item?.move_reason]).toEqual([may, reason]);
    expect(item?.actions).not.toContain("resolve");
  });
});

describe("the cap on items", () => {
  it("answers 1000 items and truncated: true when 1001 targets are in range", async () => {
    const founder = await signedUser(fx, "cal-many");
    const full = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
    await addWorkspaceMember(fx, full, founder.id, "owner");
    const many = await seedChannel(fx, full, "connected", "cal-many-c", "fixture_oauth");
    await plantMany(fx, full, many, founder.id, 1001);
    const answer = await read(founder, "", full);
    const body = (await answer.json()) as { data: { items: unknown[]; truncated: boolean } };
    expect([answer.status, body.data.items.length, body.data.truncated]).toEqual([200, 1000, true]);
  });
});

describe("the range of the read", () => {
  const instant = (ms: number, now: number) => encodeURIComponent(new Date(now + ms).toISOString());
  const DAY = 86_400_000;
  const edge = (fromMs: number, toMs: number) => {
    const now = Date.now();
    return fx.request(`${base(ws)}?from=${instant(fromMs, now)}&to=${instant(toMs, now)}`, {
      headers: { cookie: user("viewer").cookie },
    });
  };

  it.each([
    ["62 days passes", 0, 62 * DAY, 200],
    ["62 days and 1 s is a validation failure", 0, 62 * DAY + 1_000, 400],
    ["a range that ends where it starts is one", 0, 0, 400],
    ["a range that ends before it starts is one", DAY, 0, 400],
  ])("%s", async (_what, fromMs, toMs, status) => {
    expect((await edge(fromMs, toMs)).status).toBe(status);
  });

  it("includes a target at `from` and leaves out one at `to`", async () => {
    const planted = await plantTarget(fx, ws, channel, user("owner").id, { dueInMs: 20 * DAY });
    const due = (
      await fx.admin((client) =>
        client.query("SELECT due_at FROM app.post_variants WHERE id = $1", [planted.variant]),
      )
    ).rows[0].due_at as Date;
    const query = (from: Date, to: Date) =>
      fx.request(
        `${base(ws)}?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`,
        {
          headers: { cookie: user("viewer").cookie },
        },
      );
    const later = new Date(due.getTime() + DAY);
    const earlier = new Date(due.getTime() - DAY);
    expect((await itemsOf(await query(due, later))).map((item) => item.variant_id)).toContain(
      planted.variant,
    );
    expect((await itemsOf(await query(earlier, due))).map((item) => item.variant_id)).not.toContain(
      planted.variant,
    );
  });
});

describe("what an item is and carries", () => {
  type Item = { variant_id: string; state: string; due_at: string; due_tz: string; local_due: string };
  const items = async () =>
    ((await (await read(user("viewer"))).json()) as { data: { items: Item[] } }).data.items;

  it("carries the instant, the post's own zone and the wall time it was set in", async () => {
    const planted = await plantTarget(fx, ws, channel, user("owner").id);
    await fx.admin((client) =>
      client.query("UPDATE app.post_variants SET due_tz = 'Africa/Cairo', local_due = $2 WHERE id = $1", [
        planted.variant,
        `${ahead.year}-01-05 10:00`,
      ]),
    );
    const item = (await items()).find((one) => one.variant_id === planted.variant);
    expect([item?.due_tz, item?.local_due, Number.isNaN(Date.parse(item?.due_at ?? ""))]).toEqual([
      "Africa/Cairo",
      `${ahead.year}-01-05T10:00`,
      false,
    ]);
  });

  it("leaves out a draft with no due time, and shows a published and a missed target each in its own state", async () => {
    const [published, missed] = [
      await plantTarget(fx, ws, channel, user("owner").id, {
        scheduleState: "settled",
        opState: "published",
      }),
      await plantTarget(fx, ws, channel, user("owner").id, {
        scheduleState: "settled",
        opState: "missed",
        effect: "none",
      }),
    ];
    const draft = await fx.admin(async (client) => {
      const post = (
        await client.query(
          "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
          [ws, user("owner").id],
        )
      ).rows[0].id;
      return (
        await client.query(
          "INSERT INTO app.post_variants (workspace_id, post_id, channel_id) VALUES ($1, $2, $3) RETURNING id",
          [ws, post, channel],
        )
      ).rows[0].id as string;
    });
    const seen = new Map((await items()).map((item) => [item.variant_id, item.state]));
    expect([seen.get(published.variant), seen.get(missed.variant), seen.has(draft)]).toEqual([
      "published",
      "missed",
      false,
    ]);
  });
});

describe("what the calendar screens read", () => {
  it("carries every field of an item the screens read, and says whether the answer was cut", async () => {
    const planted = await plantTarget(fx, ws, channel, user("owner").id);
    const answer = (await (await read(user("viewer"))).json()) as {
      data: { items: Record<string, unknown>[]; truncated?: boolean };
    };
    const item = answer.data.items.find((one) => one.variant_id === planted.variant);
    const wanted =
      "variant_id post_id channel_id locale due_at local_due due_tz state hold_reason author_kind excerpt unscheduled_change labels actions move_reason approval_covers";
    expect([
      wanted.split(" ").filter((key) => !Object.hasOwn(item ?? {}, key)),
      typeof answer.data.truncated,
    ]).toEqual([[], "boolean"]);
  });
});

// A workspace of its own with one channel, so a count or a list holds only what the test planted.
async function ownWorkspace(name: string) {
  const founder = await signedUser(fx, name);
  const home = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  await addWorkspaceMember(fx, home, founder.id, "owner");
  const line = await seedChannel(fx, home, "connected", `${name}-c`, "fixture_oauth");
  return { founder, ws: home, channel: line };
}
type Home = Awaited<ReturnType<typeof ownWorkspace>>;

// One scheduled target whose frozen version resolved to `resolved`, sent as this channel's own.
async function plantFrozen(home: Home, resolved: { fit?: object; media?: object }): Promise<string> {
  const variant = { channel_id: home.channel, locale: null, settings: {} };
  const snapshot = {
    version: 1,
    draft: {
      variants: [
        {
          ...variant,
          post_type: "text",
          text: "frozen",
          parts: [],
          media: Object.keys(resolved.media ?? {}).map((id) => ({
            media_id: id,
            alt_text: null,
            crop: null,
          })),
        },
      ],
    },
    resolved: {
      variants: [{ ...variant, ...(resolved.fit ? { fit: resolved.fit } : {}) }],
      ...(resolved.media ? { media: resolved.media } : {}),
      manifestDigest: {},
    },
  };
  return fx.admin(async (client) => {
    const post = (
      await client.query(
        `INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
         VALUES ($1, 'user', $2, 'scheduled') RETURNING id`,
        [home.ws, home.founder.id],
      )
    ).rows[0].id as string;
    const version = (
      await client.query(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         VALUES ($1, $2, 1, 'scheduled', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
        [home.ws, post, JSON.stringify(snapshot), home.founder.id],
      )
    ).rows[0].id as string;
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, version]);
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
         frozen_version_id)
       VALUES ($1, $2, $3, 'scheduled', now() + interval '1 day', now(), 'UTC', $4)`,
      [home.ws, post, home.channel, version],
    );
    return post;
  });
}

// A stored file in `state`, with the smaller copy `fit-100-100` still being made when `copy` is asked for.
async function plantFile(home: Home, state: "pending_upload" | "ready", copy = false): Promise<string> {
  const id = randomUUID();
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, state, sha256,
         source, created_by)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'held.png', 'image/png', 4,
         $3::text, CASE WHEN $3::text = 'ready' THEN sha256($1::text::bytea) END, 'upload', $4)`,
      [id, home.ws, state, home.founder.id],
    );
    if (copy)
      await client.query(
        `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state)
         VALUES ($1::uuid, $2::uuid, 'fit-100-100', 'ws/' || $1::text || '/' || $2::text || '/1/fit', 'pending')`,
        [home.ws, id],
      );
  });
  return id;
}

describe("a target held by its media", () => {
  it.each([
    ["a file that is not ready", "pending_upload", false, true],
    ["a smaller copy that is not ready", "ready", true, true],
    // No writer makes this; the reading must not rest on that.
    ["a fit that names a file while media is empty", "ready", true, false],
  ] as const)("shows held_media in the calendar and the post: %s", async (_what, state, copy, inMedia) => {
    const home = await ownWorkspace("cal-held");
    const file = await plantFile(home, state, copy);
    const post = await plantFrozen(home, {
      media: inMedia ? { [file]: "ab".repeat(32) } : {},
      ...(copy ? { fit: { [file]: "fit-100-100" } } : {}),
    });
    const listed = (await (await read(home.founder, "", home.ws)).json()) as {
      data: { items: { post_id: string; hold_reason: string | null }[] };
    };
    const detail = (await (
      await fx.request(`/api/v1/workspaces/${home.ws}/posts/${post}`, {
        headers: { cookie: home.founder.cookie },
      })
    ).json()) as { data: { targets: { hold_reason: string | null }[] } };
    expect([
      listed.data.items.map((item) => item.hold_reason),
      detail.data.targets.map((target) => target.hold_reason),
    ]).toEqual([["held_media"], ["held_media"]]);
  });

  // The counters also hold what the connection ran before, so two looks; the routes' own connections cannot be read.
  const HELD_READS: [string, string][] = [
    ["the calendar view", "SELECT hold_reason FROM app.calendar_items_v WHERE workspace_id = $1"],
    ["the posts reading", `SELECT ${HOLD_REASON} FROM app.post_variants AS s WHERE s.workspace_id = $1`],
  ];
  it.each(HELD_READS)("is not asked about for 20 text posts, by %s", async (_what, sql) => {
    const home = await ownWorkspace("cal-text");
    for (let at = 0; at < 20; at++) await plantFrozen(home, at % 2 ? { media: {} } : {});
    const seen = await fx.admin(async (client) => {
      const look = async () =>
        Number(
          (
            await client.query(
              `SELECT coalesce(sum(calls), 0) AS calls FROM pg_stat_xact_user_functions
               WHERE schemaname = 'app' AND funcname = 'variant_held'`,
            )
          ).rows[0].calls,
        );
      await client.query("BEGIN");
      await client.query("SET LOCAL track_functions = 'all'");
      const before = await look();
      const listed = (await client.query(sql, [home.ws])).rowCount;
      const calls = (await look()) - before;
      await client.query("ROLLBACK");
      return { listed, calls };
    });
    expect(seen).toEqual({ listed: 20, calls: 0 });
  });
});

describe("the excerpt of an item", () => {
  it("is the text of the item's own channel, not of the post's first one", async () => {
    const planted = await plantTarget(fx, ws, channel, user("owner").id);
    await fx.admin((client) =>
      client.query("UPDATE app.post_variants SET text = 'Words for this channel' WHERE id = $1", [
        planted.variant,
      ]),
    );
    const answer = (await (await read(user("viewer"))).json()) as {
      data: { items: { variant_id: string; excerpt: string | null }[] };
    };
    const seen = new Map(answer.data.items.map((item) => [item.variant_id, item.excerpt]));
    expect(seen.get(planted.variant)).toBe("Words for this channel");
  });
});

describe("the language of a target", () => {
  it("carries the language of the target, null when it has none", async () => {
    const [arabic, plain] = [
      await plantTarget(fx, ws, channel, user("owner").id),
      await plantTarget(fx, ws, channel, user("owner").id),
    ];
    await fx.admin((client) =>
      client.query("UPDATE app.post_variants SET locale = 'ar' WHERE id = $1", [arabic.variant]),
    );
    const seen = new Map(
      (
        (await (await read(user("viewer"))).json()) as {
          data: { items: { variant_id: string; locale: string | null }[] };
        }
      ).data.items.map((item) => [item.variant_id, item.locale]),
    );
    expect([seen.get(arabic.variant), seen.get(plain.variant)]).toEqual(["ar", null]);
  });
});

describe("the filters that name a state or an author", () => {
  it.each([["published"], ["missed,published"], ["scheduled"], ["unknown_external_state"]])(
    "states=%s is a known value",
    async (value) => {
      expect((await read(user("viewer"), `&states=${value}`)).status).toBe(200);
    },
  );

  it.each([["bogus"], ["published,bogus"], [""]])("states=%j is a validation failure", async (value) => {
    const refused = await read(user("viewer"), `&states=${value}`);
    expect([refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([
      400,
      "validation_failed",
    ]);
  });

  it("narrows to the states and the author kinds asked for, and to nothing for a kind nobody is", async () => {
    const [done, queued] = [
      await plantTarget(fx, ws, channel, user("owner").id, {
        scheduleState: "settled",
        opState: "published",
      }),
      await plantTarget(fx, ws, channel, user("owner").id, { opState: "pending", effect: "none" }),
    ];
    const only = async (query: string) =>
      (await itemsOf(await read(user("viewer"), query))).map((item) => item.variant_id);
    const published = await only("&states=published");
    expect([published.includes(done.variant), published.includes(queued.variant)]).toEqual([true, false]);
    expect(await only("&author_kinds=service")).toEqual([]);
    expect((await only("&author_kinds=user")).includes(queued.variant)).toBe(true);
  });
});

describe("a filter naming something the caller cannot see", () => {
  async function foreignIds() {
    return fx.admin(async (client) => {
      const label = (
        await client.query(
          "INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, 'theirs ' || gen_random_uuid(), 'red') RETURNING id",
          [other],
        )
      ).rows[0].id as string;
      const campaign = (
        await client.query(
          "INSERT INTO app.campaigns (workspace_id, name, colour) VALUES ($1, 'theirs ' || gen_random_uuid(), 'red') RETURNING id",
          [other],
        )
      ).rows[0].id as string;
      return { label, campaign };
    });
  }

  it.each([
    ["a channel of another workspace", () => `&channels=${otherChannel}`],
    ["a label of another workspace", (f: { label: string; campaign: string }) => `&labels=${f.label}`],
    [
      "a campaign of another workspace",
      (f: { label: string; campaign: string }) => `&campaigns=${f.campaign}`,
    ],
    ["an id that exists nowhere", () => `&channels=${randomUUID()}`],
  ])("%s matches nothing: zero items, never every item", async (_what, query) => {
    const mine = await plantTarget(fx, ws, channel, user("owner").id);
    const foreign = await foreignIds();
    expect((await itemsOf(await read(user("viewer")))).map((item) => item.variant_id)).toContain(
      mine.variant,
    );
    const filtered = await read(user("viewer"), query(foreign));
    expect(filtered.status).toBe(200);
    expect(await itemsOf(filtered)).toEqual([]);
  });
});
