import { randomUUID } from "node:crypto";
import { expandScopes, type Scope } from "@shoutory/core/authz/scopes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bearer,
  dataOf,
  errorOf,
  mintKey,
  plantPost,
  postsPath,
  send,
  startWorld,
  variantOf,
  type World,
} from "../../support/public-posts-world.js";
import { versionRead } from "../../support/version-read.js";

// The calls that change many posts at once, asked with a key.
const SCOPES: readonly Scope[] = [
  "posts:read",
  "drafts:create",
  "posts:create",
  "posts:schedule",
  "posts:delete",
];
const START = "2099-07-01T12:00:00.000Z";
const DAY_MS = 86_400_000;
let w: World;
let key: string;

beforeAll(async () => {
  w = await startWorld();
  key = (await mintKey(w, [...SCOPES])).key;
});
afterAll(() => w.fx.close());

const query = async (text: string, params: unknown[]) =>
  (await w.fx.admin((client) => client.query(text, params))).rows;
const session = () => ({ cookie: w.owner.cookie, "idempotency-key": `twin-${randomUUID()}` });
const keyed = (of: string) => ({ ...bearer(of), "idempotency-key": `twin-${randomUUID()}` });
const base = (ws: string) => `/api/v1/workspaces/${ws}`;

async function newPost(o: { ws?: string; channel?: string; by?: string } = {}): Promise<string> {
  const headers =
    o.by !== undefined
      ? keyed(o.by)
      : o.ws === w.other
        ? { cookie: w.foreign.cookie, "idempotency-key": randomUUID() }
        : session();
  const made = await send(w, "POST", postsPath(o.ws ?? w.ws), {
    headers,
    body: { draft: { variants: [variantOf(o.channel ?? w.channel)] } },
  });
  expect(made.status).toBe(201);
  return ((await made.json()) as { data: { id: string } }).data.id;
}

async function planned(post: string, at = START): Promise<string> {
  await query(
    `UPDATE app.post_variants AS v SET schedule_state = 'scheduled', local_due = $2::timestamptz AT TIME ZONE 'UTC',
       due_tz = 'UTC', due_at = $2::timestamptz,
       frozen_version_id = (SELECT p.current_version_id FROM app.posts AS p WHERE p.id = v.post_id)
     WHERE v.post_id = $1`,
    [post, at],
  );
  await query("UPDATE app.posts SET status = 'scheduled' WHERE id = $1", [post]);
  return post;
}

// A queue with one slot a day, holding one post.
async function queued(by?: string): Promise<{ queue: string; post: string; slot: string }> {
  const [made] = await query(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, $2, 'UTC') RETURNING id",
    [w.ws, `twin-${randomUUID()}`],
  );
  const queue = made?.id as string;
  await query("INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ($1, $2, $3)", [
    w.ws,
    queue,
    w.channel,
  ]);
  await query(
    `INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
     SELECT $1, $2, day, '12:00' FROM generate_series(1, 7) AS day`,
    [w.ws, queue],
  );
  const post = await newPost(by === undefined ? {} : { by });
  const added = await send(w, "POST", postsPath(w.ws, `/${post}/queue`), {
    headers: { ...session(), ...(await versionRead(w.fx, postsPath(w.ws, `/${post}/queue`))) },
    body: { queue_id: queue },
  });
  expect(added.status).toBe(200);
  return { queue, post, slot: ((await added.json()) as { data: { slot_at: string } }).data.slot_at };
}

const dueOf = async (post: string) =>
  (
    (await query("SELECT due_at FROM app.post_variants WHERE post_id = $1", [post]))[0]?.due_at as Date | null
  )?.toISOString();
const goneOf = async (post: string) =>
  (await query("SELECT deleted_at IS NOT NULL AS gone FROM app.posts WHERE id = $1", [post]))[0]?.gone;
const labelsOf = async (post: string) =>
  (await query("SELECT label_id FROM app.post_labels WHERE post_id = $1", [post])).length;
const rowsOf = async (answer: Response) =>
  ((await answer.json()) as { data?: { rows: { outcome: string; reason?: string }[] } }).data?.rows;

interface Call {
  readonly path: (ws: string) => string;
  readonly body: unknown;
  /** True once the call has done its work on the post. */
  readonly done: () => Promise<boolean>;
}

const TWINS: Readonly<Record<string, { scope: Scope; call: () => Promise<Call> }>> = {
  "bulk delete": {
    scope: "posts:delete",
    call: async () => {
      const post = await newPost();
      const path = (ws: string) => `${base(ws)}/post-bulk/delete`;
      return { path, body: { post_ids: [post] }, done: async () => (await goneOf(post)) === true };
    },
  },
  "bulk label": {
    scope: "drafts:create",
    call: async () => {
      const post = await newPost();
      const [label] = await query(
        "INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, $2, 'red') RETURNING id",
        [w.ws, `twin-${randomUUID()}`],
      );
      const path = (ws: string) => `${base(ws)}/post-bulk/label`;
      const body = { post_ids: [post], label_ids: [label?.id] };
      return { path, body, done: async () => (await labelsOf(post)) === 1 };
    },
  },
  "bulk reschedule": {
    scope: "posts:schedule",
    call: async () => {
      const post = await planned(await newPost());
      const path = (ws: string) => `${base(ws)}/post-bulk/reschedule`;
      const body = { posts: [{ post_id: post, first_due_at: START }], shift_days: 7 };
      return { path, body, done: async () => (await dueOf(post)) !== START };
    },
  },
  "queue arrange": {
    scope: "posts:schedule",
    call: async () => {
      const { queue, post, slot } = await queued();
      const to = new Date(Date.parse(slot) + 3 * DAY_MS).toISOString();
      const path = (ws: string) => `${base(ws)}/queues/${queue}/arrange`;
      const body = { version: 1, moves: [{ post_id: post, slot_at: to }] };
      return { path, body, done: async () => (await dueOf(post)) === to };
    },
  },
};
const NAMES = Object.keys(TWINS);
const twin = (name: string) => TWINS[name] as (typeof TWINS)[string];
const ask = (path: string, body: unknown, headers: Record<string, string>) =>
  send(w, "POST", path, { headers, body });

describe("a key calls the bulk routes and the queue's arrangement", () => {
  it.each(NAMES)("%s does its work for a key with the scope", async (name) => {
    const call = await twin(name).call();
    const answer = await ask(call.path(w.ws), call.body, keyed(key));
    expect([answer.status, await call.done()]).toEqual([200, true]);
  });

  it.each(NAMES)("%s is refused to a key without its scope", async (name) => {
    const call = await twin(name).call();
    const narrow = await mintKey(
      w,
      // A scope that holds the needed one is left out with it.
      SCOPES.filter((scope) => !expandScopes([scope]).has(twin(name).scope)),
    );
    const answer = await ask(call.path(w.ws), call.body, keyed(narrow.key));
    expect([answer.status, await call.done()]).toEqual([403, false]);
  });

  it.each(NAMES)("%s asks a key for an Idempotency-Key", async (name) => {
    const call = await twin(name).call();
    const answer = await ask(call.path(w.ws), call.body, bearer(key));
    expect((await errorOf(answer))?.details?.reason).toBe("idempotency_key_required");
    expect(await call.done()).toBe(false);
  });

  it.each(NAMES)("%s of another workspace is not found for a key", async (name) => {
    const call = await twin(name).call();
    const answer = await ask(call.path(w.other), call.body, keyed(key));
    expect([answer.status, await call.done()]).toEqual([404, false]);
  });
});

describe("what a key's bulk call may not pass", () => {
  it("leaves a post of another workspace alone", async () => {
    const theirs = await newPost({ ws: w.other, channel: w.otherChannel });
    const answer = await ask(`${base(w.ws)}/post-bulk/delete`, { post_ids: [theirs] }, keyed(key));
    expect(await rowsOf(answer)).toEqual([{ post_id: theirs, outcome: "refused", reason: "not_found" }]);
    expect(await goneOf(theirs)).toBe(false);
  });

  it.each(["delete", "label", "reschedule"])("bulk %s refuses a hundred and one posts", async (action) => {
    const ids = Array.from({ length: 101 }, () => randomUUID());
    const body =
      action === "reschedule"
        ? { posts: ids.map((post_id) => ({ post_id, first_due_at: START })), shift_days: 1 }
        : { post_ids: ids, ...(action === "label" ? { label_ids: [] } : {}) };
    const answer = await ask(`${base(w.ws)}/post-bulk/${action}`, body, keyed(key));
    expect([answer.status, (await errorOf(answer))?.code]).toEqual([400, "validation_failed"]);
  });

  it.each([
    ["delete", "bulk delete"],
    ["schedule", "bulk reschedule"],
    ["schedule", "queue arrange"],
  ])("a key whose policy does not allow to %s cannot %s", async (kind, name) => {
    const made = await mintKey(w, [...SCOPES]);
    await query("UPDATE app.agent_policies SET allowed_kinds = ARRAY['create_draft'] WHERE api_key_id = $1", [
      made.id,
    ]);
    const call = await twin(name).call();
    const answer = await ask(call.path(w.ws), call.body, keyed(made.key));
    expect(await answer.text(), kind).toContain("agent_kind_not_allowed");
    expect(await call.done()).toBe(false);
  });

  it("counts a key's own post on the day a bulk move takes it to", async () => {
    const made = await mintKey(w, [...SCOPES]);
    const post = await planned(await newPost({ by: made.key }));
    const body = { posts: [{ post_id: post, first_due_at: START }], shift_days: 7 };
    const answer = await ask(`${base(w.ws)}/post-bulk/reschedule`, body, keyed(made.key));
    expect(await rowsOf(answer)).toEqual([{ post_id: post, outcome: "done", state: "scheduled" }]);
    const [counted] = await query("SELECT day::text AS day FROM app.agent_post_units WHERE post_id = $1", [
      post,
    ]);
    expect(counted?.day).toBe("2099-07-08");
  });
});

// How a post waits: the state of its target and, when it waits, what was asked and of whom.
const endOf = async (post: string) =>
  (
    await query(
      `SELECT v.schedule_state AS state,
         (SELECT r.kind || ' by ' || (r.step_plan -> 0 ->> 'kind') FROM app.approval_requests AS r
           WHERE r.workspace_id = v.workspace_id AND r.post_id = v.post_id AND r.state = 'open') AS waits
       FROM app.post_variants AS v WHERE v.post_id = $1`,
      [post],
    )
  )[0];

const scheduleAt = (by: string, post: string, day: string) =>
  ask(postsPath(w.ws, `/${post}/schedule`), { local_due: `${day}T09:00`, due_tz: "UTC" }, keyed(by));

interface Move {
  readonly post: string;
  /** The day the move takes the post to. */
  readonly day: string;
  readonly move: (by: string, more?: object) => Promise<Response>;
}

// Each way a call moves a waiting post, on a post written by the person or by a key.
const MOVES: Readonly<Record<string, (author?: string) => Promise<Move>>> = {
  "bulk reschedule": async (author) => {
    const post = await planned(await newPost(author === undefined ? {} : { by: author }));
    const body = { posts: [{ post_id: post, first_due_at: START }], shift_days: 7 };
    const path = `${base(w.ws)}/post-bulk/reschedule`;
    return { post, day: "2099-07-08", move: (by, more) => ask(path, { ...body, ...more }, keyed(by)) };
  },
  "queue arrange": async (author) => {
    const { queue, post, slot } = await queued(author);
    const to = new Date(Date.parse(slot) + 3 * DAY_MS).toISOString();
    const body = { version: 1, moves: [{ post_id: post, slot_at: to }] };
    const path = `${base(w.ws)}/queues/${queue}/arrange`;
    return { post, day: to.slice(0, 10), move: (by, more) => ask(path, { ...body, ...more }, keyed(by)) };
  },
};
const moveOf = (name: string) => MOVES[name] as (typeof MOVES)[string];

describe("a key's move of a post ends no more freely than its own schedule call", () => {
  async function agent(change: string) {
    const made = await mintKey(w, [...SCOPES]);
    await query(`UPDATE app.agent_policies SET ${change} WHERE api_key_id = $1`, [made.id]);
    return made.key;
  }

  it.each(Object.keys(MOVES))(
    "a supervised key's %s of a person's post leaves it waiting for an owner or admin, as its schedule call does",
    async (name) => {
      const by = await agent("mode = 'supervised'");
      const single = await newPost();
      expect((await scheduleAt(by, single, "2099-08-01")).status).toBe(200);
      const moved = await moveOf(name)();
      expect((await moved.move(by, { confirm_approval_reset: true })).status).toBe(200);
      const waiting = { state: "needs_approval", waits: "publish by owner_or_admin" };
      expect([await endOf(single), await endOf(moved.post)]).toEqual([waiting, waiting]);
    },
  );

  it.each(Object.keys(MOVES))(
    "a %s to a day that is full for the key's own post leaves it waiting on the budget, as its schedule call does",
    async (name) => {
      const by = await agent("daily_post_cap = 1");
      const moved = await moveOf(name)(by);
      expect((await scheduleAt(by, await newPost({ by }), moved.day)).status).toBe(200);
      const single = await newPost({ by });
      expect((await scheduleAt(by, single, moved.day)).status).toBe(200);
      expect((await moved.move(by)).status).toBe(200);
      const waiting = { state: "needs_approval", waits: "budget by owner_or_admin" };
      expect([await endOf(single), await endOf(moved.post)]).toEqual([waiting, waiting]);
    },
  );
});

async function covered() {
  const [policy] = await query(
    "INSERT INTO app.approval_policies (workspace_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id",
    [w.ws],
  );
  if (!policy) return;
  const [step] = await query(
    `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
     VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
    [w.ws, policy.id],
  );
  await query(
    "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
    [w.ws, step?.id, w.owner.id],
  );
}
const askApproval = (post: string) =>
  query("UPDATE app.posts SET approval_asked_by = $2 WHERE id = $1", [post, w.editor.id]);

// Last: the approval policy stands for every post of the workspace made after it.
describe("a key deletes a post that an approval covers", () => {
  it("a bulk delete leaves a published post whose deletion needs approval on the network, as the single delete does", async () => {
    await covered();
    await query("UPDATE app.approval_policies SET deletes_need_approval = true WHERE workspace_id = $1", [
      w.ws,
    ]);
    const [single, bulk] = [await plantPost(w, "published"), await plantPost(w, "published")];
    await askApproval(single.post);
    await askApproval(bulk.post);
    const one = await send(w, "DELETE", postsPath(w.ws, `/${single.post}`), {
      headers: { ...keyed(key), "if-match": `"${single.version}"` },
    });
    expect([(await dataOf(one)).outcome, one.status]).toEqual(["needs_approval", 202]);
    const many = await ask(`${base(w.ws)}/post-bulk/delete`, { post_ids: [bulk.post] }, keyed(key));
    expect(await rowsOf(many)).toEqual([
      { post_id: bulk.post, outcome: "refused", reason: "post_published" },
    ]);
    for (const { post } of [single, bulk]) {
      expect(await goneOf(post)).toBe(false);
      const sent = await query(
        `SELECT 1 FROM app.operations AS o JOIN app.post_variants AS v ON v.id = o.variant_id
         WHERE v.post_id = $1 AND o.kind = 'delete'`,
        [post],
      );
      expect(sent).toEqual([]);
    }
  });
});

describe("a key moves a post that an approval covers", () => {
  const stateOf = async (post: string) =>
    (await query("SELECT schedule_state FROM app.post_variants WHERE post_id = $1", [post]))[0]
      ?.schedule_state;

  it("bulk reschedule asks for the confirmation and then for a new approval", async () => {
    const post = await planned(await newPost());
    await covered();
    await askApproval(post);
    const move = (more: object) =>
      ask(
        `${base(w.ws)}/post-bulk/reschedule`,
        { posts: [{ post_id: post, first_due_at: START }], shift_days: 1, ...more },
        keyed(key),
      );
    expect(await rowsOf(await move({}))).toEqual([
      { post_id: post, outcome: "refused", reason: "approval_reset_needs_confirm" },
    ]);
    expect(await stateOf(post)).toBe("scheduled");
    expect((await rowsOf(await move({ confirm_approval_reset: true })))?.[0]?.outcome).toBe("done");
    expect(await stateOf(post)).toBe("needs_approval");
  });

  it("queue arrange asks for the confirmation and then for a new approval", async () => {
    const { queue, post, slot } = await queued();
    await covered();
    await askApproval(post);
    const to = new Date(Date.parse(slot) + 3 * DAY_MS).toISOString();
    const move = (more: object) =>
      ask(
        `${base(w.ws)}/queues/${queue}/arrange`,
        { version: 1, moves: [{ post_id: post, slot_at: to }], ...more },
        keyed(key),
      );
    const unconfirmed = await move({});
    expect((await errorOf(unconfirmed))?.details?.reason).toBe("approval_reset_needs_confirm");
    expect(await dueOf(post)).toBe(new Date(slot).toISOString());
    expect((await move({ confirm_approval_reset: true })).status).toBe(200);
    expect(await stateOf(post)).toBe("needs_approval");
  });
});
