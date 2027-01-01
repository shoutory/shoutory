import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bearer,
  mintKey,
  postsPath,
  send,
  startWorld,
  type User,
  variantOf,
  type World,
} from "../support/public-posts-world.js";
import { seedChannel, signedUser } from "../support/tenancy.js";

// The calls that change many posts at once: each post is judged by itself, and only a signed-in member may make them.
let w: World;
let viewer: User;
let reader: User;
let apiKey: string;
let second: string;

beforeAll(async () => {
  w = await startWorld();
  viewer = await member("bulk-viewer", "viewer");
  reader = await member("bulk-reader");
  const role = await send(w, "POST", `/api/v1/workspaces/${w.ws}/roles`, {
    headers: headersOf(w.owner),
    body: { name: "Reads posts", permissions: ["posts.view"] },
  });
  const roleId = ((await role.json()) as { data: { id: string } }).data.id;
  await join(reader, roleId);
  apiKey = (
    await mintKey(w, ["posts:read", "drafts:create", "posts:create", "posts:schedule", "posts:delete"])
  ).key;
  second = await seedChannel(w.fx, w.ws, "connected", "bulk-second", "fixture_oauth");
});
afterAll(() => w.fx.close());

const headersOf = (who: User) => ({ cookie: who.cookie, "idempotency-key": `bulk-${randomUUID()}` });
const join = (who: User, role: string) =>
  w.fx.admin((client) =>
    client.query("INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)", [
      w.ws,
      who.id,
      role,
    ]),
  );
async function member(label: string, system?: string): Promise<User> {
  const who = await signedUser(w.fx, label);
  if (system !== undefined) {
    await w.fx.admin((client) =>
      client.query(
        `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
         SELECT $1, $2, id FROM app.roles WHERE workspace_id IS NULL AND key = $3`,
        [w.ws, who.id, system],
      ),
    );
  }
  return who;
}

const bulkPath = (workspace: string, action: string) => `/api/v1/workspaces/${workspace}/post-bulk/${action}`;
const bulk = (who: User, action: string, body: unknown, workspace = w.ws) =>
  send(w, "POST", bulkPath(workspace, action), { headers: headersOf(who), body });

async function newPost(who: User = w.editor, workspace = w.ws, channel = w.channel): Promise<string> {
  const made = await send(w, "POST", postsPath(workspace), {
    headers: headersOf(who),
    body: { draft: { variants: [variantOf(channel)] } },
  });
  expect(made.status).toBe(201);
  return ((await made.json()) as { data: { id: string } }).data.id;
}
const deletedOf = async (post: string) =>
  (
    await w.fx.admin((c) =>
      c.query("SELECT deleted_at IS NOT NULL AS gone FROM app.posts WHERE id = $1", [post]),
    )
  ).rows[0]?.gone;
interface Row {
  post_id: string;
  outcome: string;
  reason?: string;
}
const rowsOf = async (answer: Response) =>
  ((await answer.json()) as { data?: { rows: Row[] } }).data?.rows ?? [];

const SLOT = "2099-08-01T10:00:00.000Z";
const BODIES: Record<string, (post: string) => unknown> = {
  reschedule: (post) => ({ posts: [{ post_id: post, first_due_at: SLOT }], shift_days: 7 }),
  label: (post) => ({ post_ids: [post], label_ids: [randomUUID()] }),
  delete: (post) => ({ post_ids: [post] }),
  undo: (post) => ({ post_ids: [post] }),
};
const ROUTES: [string, (who: User | "key", body: unknown, workspace?: string) => Promise<Response>][] = [
  ...Object.keys(BODIES).map(
    (action) =>
      [
        `bulk ${action}`,
        (who: User | "key", body: unknown, workspace = w.ws) =>
          send(w, "POST", bulkPath(workspace, action), {
            headers: who === "key" ? { ...bearer(apiKey), "idempotency-key": randomUUID() } : headersOf(who),
            body,
          }),
      ] as [string, (who: User | "key", body: unknown, workspace?: string) => Promise<Response>],
  ),
  [
    "queue arrange",
    (who, body, workspace = w.ws) =>
      send(w, "POST", `/api/v1/workspaces/${workspace}/queues/${randomUUID()}/arrange`, {
        headers: who === "key" ? { ...bearer(apiKey), "idempotency-key": randomUUID() } : headersOf(who),
        body,
      }),
  ],
];
const bodyFor = (route: string, post: string) =>
  route === "queue arrange"
    ? { version: 1, moves: [{ post_id: post, slot_at: SLOT }] }
    : BODIES[route.replace("bulk ", "")]?.(post);

describe("who may call them", () => {
  const CALLERS: [string, () => User | "key", number][] = [
    ["a viewer", () => viewer, 403],
    ["a custom role without posts.edit", () => reader, 403],
    ["a member of another workspace", () => w.foreign, 404],
  ];
  // A key calls the others, and its refusals are in the public API's rows; only the undo asks for a person.
  const callersOf = (route: string): typeof CALLERS =>
    route === "bulk undo" ? [...CALLERS, ["an API key", () => "key", 401]] : CALLERS;
  it.each(
    ROUTES.flatMap(([route, call]) => callersOf(route).map((one) => [route, one[0], call, one] as const)),
  )("%s: %s is refused", async (route, _who, call, [, who, status]) => {
    // An empty body from a member who may is judged on its shape, which shows that the route is there.
    expect((await call(w.editor, {})).status).toBe(400);
    const answer = await call(who(), bodyFor(route, await newPost()));
    expect(answer.status).toBe(status);
  });
});

describe("each post of a bulk call is judged by itself", () => {
  it.each(Object.keys(BODIES))("bulk %s refuses a hundred and one posts", async (action) => {
    const ids = Array.from({ length: 101 }, () => randomUUID());
    const posts = ids.map((post_id) => ({ post_id, first_due_at: SLOT }));
    const chosen = action === "reschedule" ? { posts } : { post_ids: ids };
    const answer = await bulk(w.editor, action, { ...(BODIES[action]?.("") as object), ...chosen });
    expect(answer.status).toBe(400);
  });

  it("a post of another workspace fails alone and the others are deleted", async () => {
    const mine = await newPost();
    const theirs = await newPost(w.foreign, w.other, w.otherChannel);
    const answer = await bulk(w.editor, "delete", { post_ids: [mine, theirs] });
    expect(answer.status).toBe(200);
    expect(await rowsOf(answer)).toEqual([
      { post_id: mine, outcome: "done" },
      { post_id: theirs, outcome: "refused", reason: "not_found" },
    ]);
    expect([await deletedOf(mine), await deletedOf(theirs)]).toEqual([true, false]);
  });

  it("a label goes on this workspace's post alone", async () => {
    const [mine, theirs] = [await newPost(), await newPost(w.foreign, w.other, w.otherChannel)];
    const [label] = await query(
      "INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, 'bulk label', 'red') RETURNING id",
      [w.ws],
    );
    const answer = await bulk(w.editor, "label", { post_ids: [mine, theirs], label_ids: [label?.id] });
    expect(await rowsOf(answer)).toEqual([
      { post_id: mine, outcome: "done" },
      { post_id: theirs, outcome: "refused", reason: "not_found" },
    ]);
    const labelled = await query("SELECT post_id FROM app.post_labels WHERE label_id = $1", [label?.id]);
    expect(labelled).toEqual([{ post_id: mine }]);
  });

  it("an undo restores this workspace's post alone, and the audit names who undid", async () => {
    const [mine, theirs] = [await newPost(), await newPost(w.foreign, w.other, w.otherChannel)];
    await bulk(w.editor, "delete", { post_ids: [mine] });
    await bulk(w.foreign, "delete", { post_ids: [theirs] }, w.other);
    const answer = await bulk(w.editor, "undo", { post_ids: [mine, theirs] });
    expect(await rowsOf(answer)).toMatchObject([
      { post_id: mine, outcome: "done" },
      { post_id: theirs, outcome: "refused" },
    ]);
    expect([await deletedOf(mine), await deletedOf(theirs)]).toEqual([false, true]);
    const audited = await query(
      "SELECT actor_ref, action FROM app.audit_logs WHERE resource_id = $1 AND action = 'post.undiscarded'",
      [mine],
    );
    expect(audited).toEqual([{ actor_ref: w.editor.id, action: "post.undiscarded" }]);
  });
});

// A scheduled post whose send the ledger is at, or that a client holds.
async function stuck(state: string): Promise<string> {
  const post = await newPost();
  await w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const held = state === "held";
    const variant = (
      await client.query(
        `UPDATE app.post_variants SET schedule_state = $2, local_due = '2099-07-01 10:00', due_tz = 'UTC',
           due_at = '2099-07-01T10:00:00Z', held_at = CASE WHEN $3 THEN now() END
         WHERE post_id = $1 RETURNING id`,
        [post, held ? "scheduled" : "in_progress", held],
      )
    ).rows[0].id as string;
    await client.query("UPDATE app.posts SET status = 'scheduled' WHERE id = $1", [post]);
    if (!held) {
      await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
         VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', $4, 'none', 1, 'S', now(),
           now() + interval '2 hours', $5, $6)`,
        [w.ws, variant, w.channel, state, `bulk-${randomUUID()}`, w.editor.id],
      );
    }
    await client.query("COMMIT");
  });
  return post;
}

describe("a post the ledger or a client has hold of", () => {
  const STATES: [string, string][] = [
    ["claimed", "post_in_flight"],
    ["processing", "post_in_flight"],
    ["provider_accepted", "post_in_flight"],
    ["unknown_external_state", "post_unknown_state"],
  ];
  it.each([...STATES, ["held", "held_by_client"] as [string, string]])(
    "bulk reschedule refuses a post that is %s: %s",
    async (state, reason) => {
      const post = await stuck(state);
      const answer = await shift([post], 7);
      expect(await rowsOf(answer)).toEqual([{ post_id: post, outcome: "refused", reason }]);
    },
  );

  it("bulk delete takes a post a client holds", async () => {
    const post = await stuck("held");
    const answer = await bulk(w.editor, "delete", { post_ids: [post] });
    expect(await rowsOf(answer)).toEqual([{ post_id: post, outcome: "done" }]);
  });

  it("bulk delete refuses a post that is being sent", async () => {
    const post = await stuck("claimed");
    const answer = await bulk(w.editor, "delete", { post_ids: [post] });
    expect(await rowsOf(answer)).toEqual(refused(post, "post_in_flight"));
    expect(await deletedOf(post)).toBe(false);
  });
});

const query = async (text: string, params: unknown[]) =>
  (await w.fx.admin((client) => client.query(text, params))).rows;

// A post scheduled for a local time of a zone.
async function planned(local: string, zone: string, channels = [w.channel], who = w.editor): Promise<string> {
  const made = await send(w, "POST", postsPath(w.ws), {
    headers: headersOf(who),
    body: { draft: { variants: channels.map((channel) => variantOf(channel)) } },
  });
  const post = ((await made.json()) as { data: { id: string } }).data.id;
  await query(
    `UPDATE app.post_variants AS v SET schedule_state = 'scheduled', local_due = $2::timestamp, due_tz = $3,
       due_at = $2::timestamp AT TIME ZONE $3,
       frozen_version_id = (SELECT p.current_version_id FROM app.posts AS p WHERE p.id = v.post_id)
     WHERE v.post_id = $1`,
    [post, local, zone],
  );
  await query("UPDATE app.posts SET status = 'scheduled' WHERE id = $1", [post]);
  return post;
}
const timeOf = async (post: string) =>
  (
    await query(
      `SELECT to_char(local_due, 'YYYY-MM-DD HH24:MI') AS local, due_tz AS zone,
         to_char(due_at AT TIME ZONE due_tz, 'YYYY-MM-DD HH24:MI') AS goes, schedule_state AS state
       FROM app.post_variants WHERE post_id = $1`,
      [post],
    )
  )[0];
const moved = (local: string, zone: string, state = "scheduled") => ({ local, zone, goes: local, state });
interface Listed {
  id: string;
  targets: { schedule_state: string; due_at: string | null }[];
}
// The earliest time each post still waits for, taken from the list exactly as the screen takes it and sends it back.
async function seen(ids: string[]) {
  const answer = await send(w, "GET", `${postsPath(w.ws)}?limit=100`, {
    headers: { cookie: w.editor.cookie },
  });
  const { data } = (await answer.json()) as { data: Listed[] };
  return ids.map((post_id) => {
    const waiting = (data.find((post) => post.id === post_id)?.targets ?? [])
      .filter((one) => one.schedule_state !== "draft" && one.schedule_state !== "settled")
      .flatMap((one) => one.due_at ?? [])
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    return { post_id, first_due_at: waiting[0] ?? SLOT };
  });
}
const shift = async (ids: string[], days: number, more: object = {}, who: User = w.editor) =>
  bulk(who, "reschedule", { posts: await seen(ids), shift_days: days, ...more });
const refused = (post_id: string | undefined, reason: string) => [{ post_id, outcome: "refused", reason }];

describe("moving chosen posts by a number of days", () => {
  it("keeps each local time and the distance between them, across a clock change", async () => {
    const ids = [
      await planned("2099-03-25 09:15", "Europe/London"),
      await planned("2099-03-26 18:40", "Asia/Tokyo"),
      await planned("2099-04-01 07:05", "America/New_York"),
    ];
    expect((await rowsOf(await shift(ids, 7))).map((row) => row.outcome)).toEqual(["done", "done", "done"]);
    expect(await Promise.all(ids.map(timeOf))).toEqual([
      moved("2099-04-01 09:15", "Europe/London"),
      moved("2099-04-02 18:40", "Asia/Tokyo"),
      moved("2099-04-08 07:05", "America/New_York"),
    ]);
  });

  it("refuses alone the post that would land in the past", async () => {
    const soon = new Date(Date.now() + 12 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
    const ids = [await planned(soon, "UTC"), await planned("2099-05-10 12:00", "UTC")];
    expect(await rowsOf(await shift(ids, -1))).toEqual([
      { post_id: ids[0], outcome: "refused", reason: "in_the_past" },
      { post_id: ids[1], outcome: "done", state: "scheduled" },
    ]);
    expect(await timeOf(ids[1] as string)).toEqual(moved("2099-05-09 12:00", "UTC"));
  });

  it("moves a covered post only after the approval it loses was confirmed", async () => {
    const post = await planned("2099-06-01 12:00", "UTC");
    const [policy] = await query(
      "INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id",
      [w.ws],
    );
    const [step] = await query(
      `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
       VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
      [w.ws, policy?.id],
    );
    await query(
      "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
      [w.ws, step?.id, w.owner.id],
    );
    await query("UPDATE app.posts SET approval_asked_by = $2 WHERE id = $1", [post, w.editor.id]);
    expect(await rowsOf(await shift([post], 1))).toEqual([
      { post_id: post, outcome: "refused", reason: "approval_reset_needs_confirm" },
    ]);
    const done = await shift([post], 1, { confirm_approval_reset: true });
    expect((await rowsOf(done))[0]?.outcome).toBe("done");
    expect(await timeOf(post)).toEqual(moved("2099-06-02 12:00", "UTC", "needs_approval"));
  });
});

describe("moving a covered post, or one on several channels", () => {
  it("asks the approvers once for a post on two channels", async () => {
    const post = await planned("2099-06-10 12:00", "UTC", [w.channel, second]);
    await query("UPDATE app.posts SET approval_asked_by = $2 WHERE id = $1", [post, w.editor.id]);
    const answer = await shift([post], 1, { confirm_approval_reset: true });
    expect((await rowsOf(answer))[0]?.outcome).toBe("done");
    const requests = await query("SELECT id FROM app.approval_requests WHERE post_id = $1", [post]);
    expect(requests).toHaveLength(1);
    const audited = await query(
      "SELECT action FROM app.audit_logs WHERE resource_id = $1 AND action = 'approval.requested'",
      [requests[0]?.id],
    );
    expect(audited).toHaveLength(1);
  });

  it("moves the channel that waits and leaves the one that is out", async () => {
    const post = await planned("2099-06-20 12:00", "UTC", [w.channel, second]);
    await query(
      "UPDATE app.post_variants SET schedule_state = 'settled' WHERE post_id = $1 AND channel_id = $2",
      [post, second],
    );
    expect(await rowsOf(await shift([post], 1))).toEqual([
      { post_id: post, outcome: "done", state: "scheduled" },
    ]);
    const times = await query(
      `SELECT to_char(local_due, 'MM-DD') AS day FROM app.post_variants WHERE post_id = $1
       ORDER BY schedule_state`,
      [post],
    );
    expect(times).toEqual([{ day: "06-21" }, { day: "06-20" }]);
  });
});

describe("a shift that is refused for one post", () => {
  it("moves nothing on a second call that saw the old time", async () => {
    const post = await planned("2099-06-25 12:00", "UTC");
    const body = { posts: await seen([post]), shift_days: 1 };
    await bulk(w.editor, "reschedule", body);
    expect(await rowsOf(await bulk(w.editor, "reschedule", body))).toEqual(refused(post, "version_changed"));
    expect(await timeOf(post)).toEqual(moved("2099-06-26 12:00", "UTC"));
  });

  it.each([
    ["does not exist", "2099-03-22 01:30", "local_time_nonexistent"],
    ["happens twice", "2099-10-18 01:30", "local_time_ambiguous"],
  ])("refuses a post whose time %s on the new day", async (_title, local, reason) => {
    const post = await planned(local, "Europe/London");
    expect(await rowsOf(await shift([post], 7))).toEqual(refused(post, reason));
    expect(await timeOf(post)).toEqual(moved(local, "Europe/London"));
  });

  it("needs the right to resolve for another author's send that was admitted", async () => {
    const helper = await member("bulk-helper");
    const role = await send(w, "POST", `/api/v1/workspaces/${w.ws}/roles`, {
      headers: headersOf(w.owner),
      body: { name: "Edits posts", permissions: ["posts.view", "posts.edit"] },
    });
    await join(helper, ((await role.json()) as { data: { id: string } }).data.id);
    const theirs = await admitted("2099-06-28 12:00", w.editor);
    const own = await admitted("2099-06-29 12:00", helper);
    expect(await rowsOf(await shift([theirs, own], 1, {}, helper))).toEqual([
      ...refused(theirs, "publish_resolve_needed"),
      { post_id: own, outcome: "done", state: "scheduled" },
    ]);
  });
});

// A scheduled post whose send waits in the ledger.
async function admitted(local: string, author: User): Promise<string> {
  const post = await planned(local, "UTC", [w.channel], author);
  await w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE post_id = $1", [
      post,
    ]);
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
       SELECT workspace_id, id, channel_id, 'fixture_oauth', 'publish.fixture_oauth', 'publish', 'pending', 'none',
         1, 'S', due_at, due_at + interval '2 hours', $2, $3 FROM app.post_variants WHERE post_id = $1`,
      [post, `bulk-${randomUUID()}`, author.id],
    );
    await client.query("COMMIT");
  });
  return post;
}

describe("arranging a queue over HTTP", () => {
  it("answers the slots given, and names the held post that stops a move", async () => {
    const post = await planned("2099-09-07 10:00", "UTC");
    const [queue] = await query(
      "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'arranged', 'UTC') RETURNING id",
      [w.ws],
    );
    await query(
      `INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
       SELECT $1, $2, day, '10:00' FROM generate_series(1, 7) AS day`,
      [w.ws, queue?.id],
    );
    await query(
      `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
       VALUES ($1, $2, '2099-09-07T10:00:00Z', $3)`,
      [w.ws, queue?.id, post],
    );
    const arrange = (version: number, day: string) =>
      send(w, "POST", `/api/v1/workspaces/${w.ws}/queues/${queue?.id}/arrange`, {
        headers: headersOf(w.editor),
        body: { version, moves: [{ post_id: post, slot_at: `2099-09-${day}T10:00:00.000Z` }] },
      });
    const done = await arrange(1, "08");
    expect(await done.json()).toMatchObject({
      data: {
        version: 2,
        moved: [{ post_id: post, slot_at: "2099-09-08T10:00:00.000Z", outcome: "scheduled" }],
      },
    });
    const past = await send(w, "POST", `/api/v1/workspaces/${w.ws}/queues/${queue?.id}/arrange`, {
      headers: headersOf(w.editor),
      body: { version: 2, moves: [{ post_id: post, slot_at: "2020-09-08T10:00:00.000Z" }] },
    });
    expect([past.status, await past.json()]).toMatchObject([
      422,
      { error: { details: { reason: "slot_passed", post_id: post } } },
    ]);
    await query("UPDATE app.post_variants SET held_at = now() WHERE post_id = $1", [post]);
    const held = await arrange(2, "09");
    expect([held.status, await held.json()]).toMatchObject([
      409,
      { error: { details: { reason: "held_by_client", post_id: post } } },
    ]);
    await query("UPDATE app.post_variants SET restore_held_at = now() WHERE post_id = $1", [post]);
    const both = await arrange(2, "09");
    expect([both.status, await both.json()]).toMatchObject([
      409,
      { error: { details: { reason: "held_by_restore", post_id: post } } },
    ]);
  });
});

describe("reading the posts of a queue over HTTP", () => {
  it("answers them in slot order with the version, and says which cannot move", async () => {
    const free = await planned("2099-10-05 10:00", "UTC");
    const held = await planned("2099-10-06 10:00", "UTC");
    const gone = await admitted("2099-10-07 10:00", w.editor);
    await query("UPDATE app.post_variants SET held_at = now() WHERE post_id = $1", [held]);
    const [queue] = await query(
      "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'read', 'UTC') RETURNING id",
      [w.ws],
    );
    for (const [post, day] of [
      [gone, "07"],
      [free, "05"],
      [held, "06"],
    ]) {
      await query(
        `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
         VALUES ($1, $2, $3, $4)`,
        [w.ws, queue?.id, `2099-10-${day}T10:00:00Z`, post],
      );
    }
    const path = `/api/v1/workspaces/${w.ws}/queues/${queue?.id}/posts`;
    const read = await send(w, "GET", path, { headers: { cookie: viewer.cookie } });
    const row = (post_id: string, day: string, fixed: string | null) => ({
      post_id,
      slot_at: `2099-10-${day}T10:00:00.000Z`,
      excerpt: expect.any(String),
      fixed,
    });
    expect([read.status, await read.json()]).toEqual([
      200,
      {
        data: {
          version: 1,
          posts: [row(free, "05", null), row(held, "06", "held"), row(gone, "07", "left")],
          more: false,
        },
      },
    ]);
    const foreign = await send(w, "GET", path, { headers: { cookie: w.foreign.cookie } });
    expect(foreign.status).toBe(404);
  });
});

describe("reading a queue with more posts than one answer holds", () => {
  it("answers the next 100 and says that there are more", async () => {
    const post = await planned("2099-11-01 10:00", "UTC");
    const [queue] = await query(
      "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'long', 'UTC') RETURNING id",
      [w.ws],
    );
    await w.fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `WITH made AS (
           INSERT INTO app.posts
           SELECT (jsonb_populate_record(p, jsonb_build_object('id', gen_random_uuid()))).*
             FROM app.posts AS p, generate_series(1, 101) WHERE p.id = $3
           RETURNING id)
         INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
         SELECT $1, $2, timestamptz '2099-11-02Z' + row_number() OVER () * interval '1 hour', id FROM made`,
        [w.ws, queue?.id, post],
      );
      await client.query("COMMIT");
    });
    const path = `/api/v1/workspaces/${w.ws}/queues/${queue?.id}/posts`;
    const read = await send(w, "GET", path, { headers: { cookie: viewer.cookie } });
    const { data } = (await read.json()) as { data: { posts: unknown[]; more: boolean } };
    expect([data.posts.length, data.more]).toEqual([100, true]);
  });
});

// A post whose window ended while its channel was away: it waits for a person, and nothing was sent.
async function latePost(): Promise<{ post: string; operation: string }> {
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const post = await admitted(`${yesterday} 10:00`, w.editor);
  const operation = await w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.post_variants SET schedule_state = 'held' WHERE post_id = $1", [post]);
    await client.query("UPDATE app.posts SET status = 'needs_attention' WHERE id = $1", [post]);
    const made = await client.query(
      `UPDATE app.operations AS o SET state = 'needs_human', reason_code = 'past_due_after_reconnect'
       FROM app.post_variants AS v WHERE v.id = o.variant_id AND v.post_id = $1 RETURNING o.id`,
      [post],
    );
    await client.query("COMMIT");
    return made.rows[0].id as string;
  });
  return { post, operation };
}

const lateBody = (posts: { post: string; operation: string }[], more: object = {}, channel = w.channel) => ({
  channel_id: channel,
  posts: posts.map((one) => ({ post_id: one.post, operation_ids: [one.operation] })),
  ...more,
});
const done = (post: string) => ({ post_id: post, outcome: "done", state: "scheduled" });

// A thread whose first part went out before the channel went away: what waits is its second part.
async function halfSent(): Promise<{ post: string; operation: string }> {
  const late = await latePost();
  await w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, settled_at)
       SELECT workspace_id, variant_id, channel_id, provider_id, queue, kind, 'published', 'confirmed', 1, 'W', due_at,
         lateness_deadline, $2, requested_by, due_at FROM app.operations WHERE id = $1`,
      [late.operation, `bulk-${randomUUID()}`],
    );
    await client.query("UPDATE app.operations SET part_index = 1 WHERE id = $1", [late.operation]);
    await client.query("COMMIT");
  });
  return late;
}
// What another person's answer leaves: the send is no longer the one that waited.
async function answeredMeanwhile(): Promise<{ post: string; operation: string }> {
  const late = await latePost();
  await w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.operations SET state = 'retry_wait', reason_code = NULL WHERE id = $1", [
      late.operation,
    ]);
    await client.query("COMMIT");
  });
  return late;
}

describe("late posts are moved together, and a half-sent thread is refused alone", () => {
  it("answers each post for itself", async () => {
    const [half, changed, waiting] = [await halfSent(), await answeredMeanwhile(), await latePost()];
    const body = lateBody([half, changed, waiting], { shift_days: 7 });
    expect(await rowsOf(await bulk(w.editor, "late-move", body))).toEqual([
      ...refused(half.post, "resolution_not_allowed"),
      ...refused(changed.post, "version_changed"),
      done(waiting.post),
    ]);
    expect((await timeOf(half.post))?.state).toBe("held");
    expect((await timeOf(waiting.post))?.state).toBe("scheduled");
  });
});

// A late post of the Owner's, so an Editor may not answer it.
async function ownersLatePost(): Promise<{ post: string; operation: string }> {
  const late = await latePost();
  await query("UPDATE app.posts SET author_id = $2 WHERE id = $1", [late.post, w.owner.id]);
  return late;
}

describe("a late move touches no post of another workspace, of another channel, or that the presser may not resolve", () => {
  it("moves the Editor's own late post and refuses the Owner's", async () => {
    const [own, theirs] = [await latePost(), await ownersLatePost()];
    const answer = await bulk(w.editor, "late-move", lateBody([own, theirs], { shift_days: 7 }));
    expect(await rowsOf(answer)).toEqual([done(own.post), ...refused(theirs.post, "not_found")]);
    expect((await timeOf(theirs.post))?.state).toBe("held");
  });

  it("answers a post of another channel and of another workspace as it answers an unknown one", async () => {
    const late = await latePost();
    const beside = await bulk(w.editor, "late-move", lateBody([late], { shift_days: 7 }, second));
    expect(await rowsOf(beside)).toEqual(refused(late.post, "not_found"));
    const foreign = { post: await newPost(w.foreign, w.other, w.otherChannel), operation: randomUUID() };
    const unknown = { post: randomUUID(), operation: randomUUID() };
    const answer = await bulk(w.editor, "late-move", lateBody([foreign, unknown], { shift_days: 7 }));
    expect(await rowsOf(answer)).toEqual([
      ...refused(foreign.post, "not_found"),
      ...refused(unknown.post, "not_found"),
    ]);
    expect((await timeOf(late.post))?.state).toBe("held");
  });
});

// Copies of one late post on a channel of their own, a minute apart, written past the triggers.
async function copies(of: { post: string }, channel: string, count: number, state: "held" | "scheduled") {
  const shift = state === "held" ? "n * interval '1 minute'" : "interval '3 days' + n * interval '1 minute'";
  await w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `WITH made AS (SELECT n, uuidv7() AS post, uuidv7() AS variant FROM generate_series(1, $3) AS n),
       posts AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status, current_version_id)
         SELECT made.post, p.workspace_id, p.author_kind, p.author_id, 'needs_attention', p.current_version_id
           FROM made, app.posts AS p WHERE p.id = $1),
       variants AS (INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, "text", schedule_state,
           frozen_version_id, local_due, due_tz, due_at)
         SELECT made.variant, v.workspace_id, made.post, $2, v."text", $4, v.frozen_version_id, v.local_due + ${shift},
           v.due_tz, v.due_at + ${shift} FROM made, app.post_variants AS v WHERE v.post_id = $1)
       INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, reason_code, due_at, lateness_deadline, idempotency_marker, requested_by)
       SELECT o.workspace_id, made.variant, $2, o.provider_id, o.queue, o.kind, 'needs_human', 'none', 1, 'S',
         'past_due_after_reconnect', o.due_at, o.lateness_deadline, 'copy-' || made.variant, o.requested_by
         FROM made, app.operations AS o JOIN app.post_variants AS v ON v.id = o.variant_id
         WHERE v.post_id = $1 AND $4 = 'held'`,
      [of.post, channel, count, state],
    );
    await client.query("COMMIT");
  });
}

interface LateList {
  data: { post_id: string; group: string; due_at: string; may_answer: boolean; operation_ids: string[] }[];
  meta: { ahead: number; next_cursor: string | null };
}

describe("the list of late posts holds 100 rows a page, in order of their time, and counts those still ahead", () => {
  let channel: string;
  beforeAll(async () => {
    channel = await seedChannel(w.fx, w.ws, "connected", "bulk-late", "fixture_oauth");
    const late = await latePost();
    await copies(late, channel, 101, "held");
    await copies(late, channel, 2, "scheduled");
  });
  const read = async (who: User, cursor: string | null = null) => {
    const after = cursor === null ? "" : `&cursor=${cursor}`;
    const path = `/api/v1/workspaces/${w.ws}/late-posts?channel_id=${channel}${after}`;
    const answer = await send(w, "GET", path, { headers: { cookie: who.cookie } });
    expect(answer.status, await answer.clone().text()).toBe(200);
    return (await answer.json()) as LateList;
  };

  it("reads them in two pages, each row after the one before", async () => {
    const first = await read(w.editor);
    const rest = await read(w.editor, first.meta.next_cursor);
    expect([first.data.length, rest.data.length, rest.meta.next_cursor]).toEqual([100, 1, null]);
    const times = [...first.data, ...rest.data].map((row) => row.due_at);
    expect(times).toEqual([...times].sort());
    expect(new Set([...first.data, ...rest.data].map((row) => row.post_id)).size).toBe(101);
    expect([first.meta.ahead, first.data[0]?.group, first.data[0]?.operation_ids.length]).toEqual([
      2,
      "late",
      1,
    ]);
  });

  it("says which rows the reader may answer", async () => {
    const answerable = async (who: User) => new Set((await read(who)).data.map((row) => row.may_answer));
    expect(await answerable(w.editor)).toEqual(new Set([true]));
    expect(await answerable(viewer)).toEqual(new Set([false]));
  });

  it("is not read by an API key", async () => {
    const path = `/api/v1/workspaces/${w.ws}/late-posts?channel_id=${channel}`;
    const answer = await send(w, "GET", path, { headers: bearer(apiKey) });
    expect(answer.status).toBe(401);
  });
});

describe("a second press of a bulk move moves nothing twice", () => {
  it.each<[string, object, string]>([
    ["late-move", { shift_days: 7 }, "scheduled"],
    ["drop", {}, "draft"],
  ])("two presses of %s at once act once and say so for the other", async (action, more, state) => {
    const late = await latePost();
    const body = {
      channel_id: w.channel,
      posts: [{ post_id: late.post, operation_ids: [late.operation] }],
      ...more,
    };
    const answers = await Promise.all([bulk(w.editor, action, body), bulk(w.editor, action, body)]);
    const outcomes = (await Promise.all(answers.map(rowsOf))).flat().map((row) => row.outcome);
    expect(outcomes.sort()).toEqual(["done", "refused"]);
    expect((await timeOf(late.post))?.state).toBe(state);
    const left = await query(
      `SELECT o.state FROM app.operations o JOIN app.post_variants v ON v.id = o.variant_id WHERE v.post_id = $1`,
      [late.post],
    );
    expect(left).toEqual([{ state: "cancelled" }]);
  });

  it("is not open to an API key, which may not leave a late post", async () => {
    const late = await latePost();
    const answer = await send(w, "POST", bulkPath(w.ws, "drop"), {
      headers: { ...bearer(apiKey), "idempotency-key": randomUUID() },
      body: { channel_id: w.channel, posts: [{ post_id: late.post, operation_ids: [late.operation] }] },
    });
    expect(answer.status).toBe(401);
  });
});

describe("a bulk call sent again, or naming a post out of reach", () => {
  it("answers the first result and acts once", async () => {
    const post = await planned("2099-07-10 12:00", "UTC");
    const body = { posts: await seen([post]), shift_days: 2 };
    const once = () =>
      send(w, "POST", bulkPath(w.ws, "reschedule"), {
        headers: { cookie: w.editor.cookie, "idempotency-key": `bulk-again-${post}` },
        body,
      });
    const [first, second] = [await rowsOf(await once()), await rowsOf(await once())];
    expect(first).toEqual([{ post_id: post, outcome: "done", state: "scheduled" }]);
    expect(second).toEqual(first);
    expect(await timeOf(post)).toEqual(moved("2099-07-12 12:00", "UTC"));
  });

  it("deletes another author's admitted send only for one who may resolve it", async () => {
    const helper = await member("bulk-deleter");
    const role = await send(w, "POST", `/api/v1/workspaces/${w.ws}/roles`, {
      headers: headersOf(w.owner),
      body: { name: "Removes posts", permissions: ["posts.view", "posts.edit"] },
    });
    await join(helper, ((await role.json()) as { data: { id: string } }).data.id);
    const theirs = await admitted("2099-07-20 12:00", w.editor);
    const own = await admitted("2099-07-21 12:00", helper);
    expect(await rowsOf(await bulk(helper, "delete", { post_ids: [theirs, own] }))).toEqual([
      ...refused(theirs, "publish_resolve_needed"),
      { post_id: own, outcome: "done" },
    ]);
    expect([await deletedOf(theirs), await deletedOf(own)]).toEqual([false, true]);
  });
});
