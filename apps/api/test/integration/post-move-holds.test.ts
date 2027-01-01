import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bearer,
  errorOf,
  mintKey,
  postsPath,
  send,
  startWorld,
  type User,
  variantOf,
  type World,
} from "../support/public-posts-world.js";
import { seedChannel, signedUser } from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";

// Whoever moves somebody else's post to another time sends it out then, so the post waits as if they had asked for it,
// and they are asked to confirm first. The three ways: the calendar's move, the bulk move and the queue's arrangement.
const START = "2099-07-01T12:00:00.000Z";
const DAY_MS = 86_400_000;
let w: World;
let marked: User;
let unmarked: User;

beforeAll(async () => {
  w = await startWorld();
  marked = await editorSeat("move-marked");
  unmarked = await editorSeat("move-unmarked");
  await query(
    "UPDATE app.workspace_members SET needs_approval = true WHERE workspace_id = $1 AND user_id = $2",
    [w.ws, marked.id],
  );
  await policyOfTheOwner();
});
afterAll(() => w.fx.close());

const query = async (text: string, params: unknown[]) =>
  (await w.fx.admin((client) => client.query(text, params))).rows;
const session = (who: User) => ({ cookie: who.cookie, "idempotency-key": `move-${randomUUID()}` });
const keyed = (of: string) => ({ ...bearer(of), "idempotency-key": `move-${randomUUID()}` });
const base = () => `/api/v1/workspaces/${w.ws}`;

async function editorSeat(label: string): Promise<User> {
  const who = await signedUser(w.fx, label);
  await query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     SELECT $1, $2, id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'`,
    [w.ws, who.id],
  );
  return who;
}

async function policyOfTheOwner(): Promise<void> {
  const [policy] = await query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [
    w.ws,
  ]);
  const [step] = await query(
    `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
     VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
    [w.ws, policy?.id],
  );
  await query(
    "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
    [w.ws, step?.id, w.owner.id],
  );
}

async function agent(change: string): Promise<string> {
  const made = await mintKey(w, ["posts:read", "drafts:create", "posts:create", "posts:schedule"]);
  await query(`UPDATE app.agent_policies SET ${change} WHERE api_key_id = $1`, [made.id]);
  return made.key;
}

async function newPost(headers = session(w.owner) as Record<string, string>): Promise<string> {
  const made = await send(w, "POST", postsPath(w.ws), {
    headers,
    body: { draft: { variants: [variantOf(w.channel)] } },
  });
  expect(made.status).toBe(201);
  return ((await made.json()) as { data: { id: string } }).data.id;
}

async function planned(post: string): Promise<{ post: string; variant: string }> {
  const [variant] = await query(
    `UPDATE app.post_variants AS v SET schedule_state = 'scheduled', local_due = $2::timestamptz AT TIME ZONE 'UTC',
       due_tz = 'UTC', due_at = $2::timestamptz,
       frozen_version_id = (SELECT p.current_version_id FROM app.posts AS p WHERE p.id = v.post_id)
     WHERE v.post_id = $1 RETURNING v.id`,
    [post, START],
  );
  await query("UPDATE app.posts SET status = 'scheduled' WHERE id = $1", [post]);
  return { post, variant: variant?.id as string };
}

// A queue with one slot a day, holding one post of the owner's.
async function queued(): Promise<{ queue: string; post: string; slot: string }> {
  const [made] = await query(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, $2, 'UTC') RETURNING id",
    [w.ws, `move-${randomUUID()}`],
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
  const post = await newPost();
  const added = await send(w, "POST", postsPath(w.ws, `/${post}/queue`), {
    headers: { ...session(w.owner), ...(await versionRead(w.fx, postsPath(w.ws, `/${post}/queue`))) },
    body: { queue_id: queue },
  });
  expect(added.status).toBe(200);
  return { queue, post, slot: ((await added.json()) as { data: { slot_at: string } }).data.slot_at };
}

// How a post stands: the state of its target and, when it waits, what was asked and of whom.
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
const dueOf = async (post: string) => {
  const [row] = await query("SELECT due_at FROM app.post_variants WHERE post_id = $1", [post]);
  const due = row?.due_at as Date;
  return due.toISOString();
};

interface Moved {
  readonly post: string;
  /** The move as this mover sends it; "asked" when it was answered with the question, else "done". */
  readonly send: (headers: Record<string, string>, more: object) => Promise<string>;
}

const rowOutcome = async (answer: Response) => {
  const row = ((await answer.json()) as { data: { rows: { outcome: string; reason?: string }[] } }).data
    .rows[0];
  return row?.outcome === "done" ? "done" : (row?.reason ?? "no row");
};
const wholeOutcome = async (answer: Response) =>
  answer.status === 200 ? "done" : String((await errorOf(answer))?.details?.reason);

const WAYS: Readonly<Record<string, () => Promise<Moved>>> = {
  "the calendar's move": async () => {
    const { post, variant } = await planned(await newPost());
    const body = {
      variant_id: variant,
      local_due: "2099-07-08T12:00",
      due_tz: "UTC",
      expected_due_at: START,
    };
    const path = postsPath(w.ws, `/${post}/reschedule`);
    return {
      post,
      send: async (headers, more) =>
        wholeOutcome(await send(w, "POST", path, { headers, body: { ...body, ...more } })),
    };
  },
  "the bulk move": async () => {
    const { post } = await planned(await newPost());
    const body = { posts: [{ post_id: post, first_due_at: START }], shift_days: 7 };
    return {
      post,
      send: async (headers, more) =>
        rowOutcome(
          await send(w, "POST", `${base()}/post-bulk/reschedule`, { headers, body: { ...body, ...more } }),
        ),
    };
  },
  "the queue's arrangement": async () => {
    const { queue, post, slot } = await queued();
    const to = new Date(Date.parse(slot) + 3 * DAY_MS).toISOString();
    const body = { version: 1, moves: [{ post_id: post, slot_at: to }] };
    return {
      post,
      send: async (headers, more) =>
        wholeOutcome(
          await send(w, "POST", `${base()}/queues/${queue}/arrange`, { headers, body: { ...body, ...more } }),
        ),
    };
  },
};

const MOVERS: Readonly<Record<string, { holds: boolean; as: () => Promise<Record<string, string>> }>> = {
  "a marked member": { holds: true, as: async () => session(marked) },
  "a supervised key": { holds: true, as: async () => keyed(await agent("mode = 'supervised'")) },
  "an unmarked member": { holds: false, as: async () => session(unmarked) },
  "a bounded key": { holds: false, as: async () => keyed(await agent("mode = 'bounded'")) },
};

// The calendar's move takes a signed-in person only.
const TABLE = Object.keys(MOVERS).flatMap((mover) =>
  Object.keys(WAYS)
    .filter((way) => !(mover.endsWith("key") && way === "the calendar's move"))
    .map((way) => [mover, way] as const),
);

const UNMOVED = { state: "scheduled", waits: null };

describe("a move of another person's post that nothing covers", () => {
  it.each(TABLE)("by %s through %s", async (mover, way) => {
    const { holds, as } = MOVERS[mover] as (typeof MOVERS)[string];
    const moved = await (WAYS[way] as (typeof WAYS)[string])();
    const headers = await as();
    const from = await dueOf(moved.post);
    const again = () => ({ ...headers, "idempotency-key": `move-${randomUUID()}` });
    const first = await moved.send(headers, {});
    if (!holds) {
      expect([first, await endOf(moved.post)]).toEqual(["done", UNMOVED]);
      expect(await dueOf(moved.post)).not.toBe(from);
      return;
    }
    expect([first, await endOf(moved.post), await dueOf(moved.post)]).toEqual([
      "approval_reset_needs_confirm",
      UNMOVED,
      from,
    ]);
    expect(await moved.send(again(), { confirm_approval_reset: true })).toBe("done");
    expect(await endOf(moved.post)).toEqual({ state: "needs_approval", waits: "publish by members" });
  });
});

describe("a move of one channel of a post whose other channel still has to go out", () => {
  const moveOne = async (who: User) => {
    const second = await seedChannel(w.fx, w.ws, "connected", `move-${randomUUID()}`, "fixture_oauth");
    const made = await send(w, "POST", postsPath(w.ws), {
      headers: session(w.owner),
      body: { draft: { variants: [variantOf(w.channel), variantOf(second)] } },
    });
    const post = ((await made.json()) as { data: { id: string } }).data.id;
    await planned(post);
    const [variant] = await query("SELECT id FROM app.post_variants WHERE post_id = $1 AND channel_id = $2", [
      post,
      w.channel,
    ]);
    const body = {
      variant_id: variant?.id,
      local_due: "2099-07-08T12:00",
      due_tz: "UTC",
      expected_due_at: START,
    };
    const times = () =>
      query("SELECT due_at, schedule_state AS state FROM app.post_variants WHERE post_id = $1 ORDER BY id", [
        post,
      ]);
    const move = (more: object) =>
      send(w, "POST", postsPath(w.ws, `/${post}/reschedule`), {
        headers: session(who),
        body: { ...body, ...more },
      });
    return { move, times };
  };

  it.each([
    ["without", {}],
    ["with", { confirm_approval_reset: true }],
  ])("is refused as the whole post's to a marked member, %s the confirmation", async (_name, more) => {
    const { move, times } = await moveOne(marked);
    const before = await times();
    expect([await wholeOutcome(await move(more)), await times()]).toEqual(["approval_whole_post", before]);
  });

  it("is made for an unmarked member", async () => {
    const { move, times } = await moveOne(unmarked);
    const before = await times();
    expect(await wholeOutcome(await move({}))).toBe("done");
    expect(await times()).not.toEqual(before);
  });
});

describe("the row of a bulk move that was made", () => {
  it.each([
    ["a marked member", "needs_approval"],
    ["an unmarked member", "scheduled"],
  ])("says for %s that the post is %s", async (mover, state) => {
    const { post } = await planned(await newPost());
    const headers = await (MOVERS[mover] as (typeof MOVERS)[string]).as();
    const body = {
      posts: [{ post_id: post, first_due_at: START }],
      shift_days: 7,
      confirm_approval_reset: true,
    };
    const answer = await send(w, "POST", `${base()}/post-bulk/reschedule`, { headers, body });
    expect(((await answer.json()) as { data: { rows: unknown } }).data.rows).toEqual([
      { post_id: post, outcome: "done", state },
    ]);
  });
});

describe("a supervised key moves a bounded key's post that waits for its budget", () => {
  const scheduleAt = async (by: string, post: string, day: string) => {
    const path = postsPath(w.ws, `/${post}/schedule`);
    const body = { local_due: `${day}T09:00`, due_tz: "UTC" };
    expect((await send(w, "POST", path, { headers: keyed(by), body })).status).toBe(200);
  };

  it("leaves it waiting for the publish approval once the budget is allowed", async () => {
    const author = await agent("mode = 'bounded', daily_post_cap = 1");
    const mover = await agent("mode = 'supervised'");
    await scheduleAt(author, await newPost(keyed(author)), "2099-09-01");
    const post = await newPost(keyed(author));
    await scheduleAt(author, post, "2099-09-01");
    // The day it is moved to is full too, so it still waits for the budget after the move.
    await scheduleAt(author, await newPost(keyed(author)), "2099-09-08");
    expect((await endOf(post))?.waits).toBe("budget by owner_or_admin");
    const body = {
      posts: [{ post_id: post, first_due_at: await dueOf(post) }],
      shift_days: 7,
      confirm_approval_reset: true,
    };
    const moved = await send(w, "POST", `${base()}/post-bulk/reschedule`, { headers: keyed(mover), body });
    expect(await rowOutcome(moved)).toBe("done");
    const [request] = await query(
      "SELECT id FROM app.approval_requests WHERE post_id = $1 AND kind = 'budget' AND state = 'open'",
      [post],
    );
    const decided = await send(w, "POST", `${base()}/budget-requests/${request?.id}/decide`, {
      headers: session(w.owner),
      body: { decision: "approve" },
    });
    expect(decided.status).toBe(200);
    expect(await endOf(post)).toEqual({ state: "needs_approval", waits: "publish by members" });
  });
});
