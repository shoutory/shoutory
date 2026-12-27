import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, LEDGER } from "../support/approval-db.js";
import {
  markAsked,
  markNeedsApproval,
  plantChannel,
  plantOperation,
  plantPolicy,
  seat,
} from "../support/approval-seed.js";
import { force, markHeld, operationsOf, queuedBehind, said } from "../support/hold-seed.js";
import { U } from "../support/members-seed.js";
import {
  ARRANGE,
  arrange,
  arrangeParams,
  at,
  later,
  type Move,
  otherQueuePost,
  type Queued,
  type QueueWorld,
  queueWorld,
  standing,
} from "../support/queue-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// Moving queued posts between slots: all the moves of one call happen, or none does.
const t = approvalDb();

const CLAIM = "SELECT id FROM app.claim_operations('publish.approval-floor', 100, 'arrange-test')";
const ADMIT = "SELECT * FROM app.admit_due_targets(500, $1::jsonb)";

const post = (w: QueueWorld, i: number) => w.posts[i] as QueueWorld["posts"][number];
const untouched = (w: QueueWorld) => w.posts.map((one) => at(one.slot));
const swap = (w: QueueWorld, a: number, b: number): Move[] => [
  [post(w, a).post, post(w, b).slot],
  [post(w, b).post, post(w, a).slot],
];
const tx = () => openTx(t.pool("app"), null);
const at15 = (slot: Date) => new Date(slot.getTime() + 15 * 60_000);
const editorTx = (w: QueueWorld, user: string = U.editor) => openTx(t.pool("app"), seat(user, w.ws));
const ledgerTx = () => openTx(t.pool("worker"), LEDGER);
const closeAll = async (...clients: Awaited<ReturnType<typeof tx>>[]) => {
  for (const client of clients) {
    await client.query("ROLLBACK");
    client.release();
  }
};

describe("arranging a queue", () => {
  it("moves a post to the top, another to a free slot, in one call", async () => {
    const w = await queueWorld(t);
    const free = later(post(w, 2).slot, 1);
    const answer = await arrange(t, w, [...swap(w, 0, 1), [post(w, 2).post, free]]);
    expect(answer.error?.message).toBeUndefined();
    expect(await standing(t, w)).toEqual([at(post(w, 1).slot), at(post(w, 0).slot), at(free)]);
  });

  it("two people at once: each post keeps one slot, the second is told the queue changed, nobody deadlocks", async () => {
    const w = await queueWorld(t);
    const moves = [swap(w, 0, 1), swap(w, 2, 1)] as const;
    const outcome = await holdThenRace(t.rows, await editorTx(w), await editorTx(w, U.admin), (client, n) =>
      client.query(ARRANGE, arrangeParams(w, moves[n - 1] as Move[])),
    );
    expect((outcome.secondError as { message?: string } | undefined)?.message).toContain("version_changed");
    expect(await standing(t, w)).toEqual([at(post(w, 1).slot), at(post(w, 0).slot), at(post(w, 2).slot)]);
  });

  it("a slot another post holds, which the call does not move, is taken", async () => {
    const w = await queueWorld(t);
    const answer = await arrange(t, w, [[post(w, 0).post, post(w, 1).slot]]);
    expect(said(answer)).toContain("slot_taken");
    expect(await standing(t, w)).toEqual(untouched(w));
  });

  it("a slot whose time has passed is refused with a word of its own", async () => {
    const w = await queueWorld(t);
    const answer = await arrange(t, w, [[post(w, 0).post, new Date(Date.now() - 60_000)]]);
    expect(said(answer)).toContain("slot_passed");
    expect(await standing(t, w)).toEqual(untouched(w));
  });
});

describe("an arrange that is not a plain exchange of slots", () => {
  it.each<[string, (w: QueueWorld) => Move[], string]>([
    ["a time that is no slot of the queue", (w) => [[post(w, 0).post, at15(post(w, 2).slot)]], "not_a_slot"],
    [
      "a post named twice",
      (w) => [
        [post(w, 0).post, post(w, 1).slot],
        [post(w, 0).post, post(w, 2).slot],
      ],
      "queue: refused",
    ],
    [
      "one slot given twice",
      (w) => [
        [post(w, 0).post, post(w, 2).slot],
        [post(w, 1).post, post(w, 2).slot],
      ],
      "queue: refused",
    ],
  ])("refuses %s", async (_title, moves, reason) => {
    const w = await queueWorld(t);
    expect(said(await arrange(t, w, moves(w)))).toContain(reason);
    expect(await standing(t, w)).toEqual(untouched(w));
  });

  it("refuses a viewer", async () => {
    const w = await queueWorld(t, 2);
    const answer = await arrange(t, w, swap(w, 0, 1), { ctx: seat(U.viewer, w.ws) });
    expect(answer.error?.code).toBe("42501");
    expect(await standing(t, w)).toEqual(untouched(w));
  });
});

describe("a move at once with the ledger", () => {
  it("admission first: the move waits, is refused, and one send stays", async () => {
    const w = await queueWorld(t, 2, 200);
    const [ledger, mover] = [await ledgerTx(), await editorTx(w)];
    try {
      await ledger.query(ADMIT, [FACTS]);
      const free = later(post(w, 1).slot, 1);
      const ended = await queuedBehind(
        t,
        ledger,
        mover,
        ARRANGE,
        arrangeParams(w, [[post(w, 0).post, free]]),
      );
      expect([ended.waited, ended.error?.includes("post_in_flight")]).toEqual([true, true]);
    } finally {
      await closeAll(ledger, mover);
    }
    expect(await operationsOf(t, post(w, 0).variant)).toHaveLength(1);
  });

  it("move first: admission takes nothing of it before or after", async () => {
    const w = await queueWorld(t, 2, 200);
    const mover = await editorTx(w);
    try {
      await mover.query(ARRANGE, arrangeParams(w, [[post(w, 0).post, later(post(w, 1).slot, 1)]]));
      await t.admit();
      await mover.query("COMMIT");
    } finally {
      await closeAll(mover);
    }
    await t.admit();
    expect(await operationsOf(t, post(w, 0).variant)).toEqual([]);
  });

  it("an exchange where one post was claimed a moment before moves nothing", async () => {
    const w = await queueWorld(t, 2, 200);
    await t.admit();
    await force(
      t,
      "UPDATE app.operations SET due_at = now(), next_attempt_at = now() WHERE variant_id = $1",
      [post(w, 0).variant],
    );
    const [ledger, mover] = [await ledgerTx(), await editorTx(w)];
    try {
      await ledger.query(CLAIM);
      const ended = await queuedBehind(t, ledger, mover, ARRANGE, arrangeParams(w, swap(w, 0, 1)));
      expect(ended.error).toContain("post_in_flight");
    } finally {
      await closeAll(ledger, mover);
    }
    expect((await standing(t, w)).map((one) => one.slot)).toEqual(
      w.posts.map((one) => one.slot.toISOString()),
    );
  });
});

const sending = async (w: QueueWorld, state: string) => {
  await t.admin((admin) =>
    plantOperation(admin, w.ws, { variant: post(w, 0).variant, channel: w.channel, state }),
  );
  await force(t, "UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [
    post(w, 0).variant,
  ]);
};

describe("a post the ledger or a client has hold of", () => {
  it.each<[string, string]>([
    ["claimed", "post_in_flight"],
    ["processing", "post_in_flight"],
    ["provider_accepted", "post_in_flight"],
    ["unknown_external_state", "post_unknown_state"],
  ])("%s is not moved: %s", async (state, reason) => {
    const w = await queueWorld(t);
    await sending(w, state);
    const answer = await arrange(t, w, swap(w, 0, 1));
    expect(said(answer)).toContain(reason);
    expect((await standing(t, w)).map((one) => one.slot)).toEqual(
      w.posts.map((one) => one.slot.toISOString()),
    );
  });

  it("one held post in a longer list refuses the whole arrange and is named", async () => {
    const w = await queueWorld(t);
    await t.admin((admin) => markHeld(admin, post(w, 1).variant, randomUUID()));
    const answer = await arrange(t, w, [
      [post(w, 0).post, post(w, 1).slot],
      [post(w, 1).post, post(w, 2).slot],
      [post(w, 2).post, post(w, 0).slot],
    ]);
    expect(said(answer)).toContain("held_by_client");
    expect((answer.error as { detail?: string } | undefined)?.detail).toBe(post(w, 1).post);
    expect(await standing(t, w)).toEqual(untouched(w));
  });

  it.each<[string, (w: QueueWorld) => Promise<Queued>]>([
    ["a post of another workspace", async () => post(await queueWorld(t, 1), 0)],
    ["a post of another queue", (w) => otherQueuePost(t, w)],
  ])("%s is answered as an unknown post and nothing changes", async (_title, elsewhere) => {
    const w = await queueWorld(t, 2);
    const other = await elsewhere(w);
    const slotBefore = await t.rows("SELECT slot_at FROM app.queue_slot_claims WHERE post_id = $1", [
      other.post,
    ]);
    const free = later(post(w, 1).slot, 1);
    const named = await arrange(t, w, [
      [post(w, 0).post, free],
      [other.post, post(w, 0).slot],
    ]);
    const unknown = await arrange(t, w, [[randomUUID(), free]]);
    expect([named.error?.code, said(named)]).toEqual([unknown.error?.code, said(unknown)]);
    expect(said(named)).toContain("queue: refused");
    expect(await standing(t, w)).toEqual(untouched(w));
    expect(
      await t.rows("SELECT slot_at FROM app.queue_slot_claims WHERE post_id = $1", [other.post]),
    ).toEqual(slotBefore);
  });
});

// Two queued posts, the first of which needs an approval to move.
const covered = async () => {
  const w = await queueWorld(t, 2);
  await t.admin(async (admin) => {
    await plantPolicy(admin, w.ws, {
      steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] }],
    });
    await markAsked(admin, post(w, 0).post, U.editor);
  });
  return w;
};
// Both posts wait with a request of their own, having changed places once.
const bothWaiting = async () => {
  const w = await covered();
  await t.admin((admin) => markAsked(admin, post(w, 1).post, U.editor));
  const done = await arrange(t, w, swap(w, 0, 1), { confirm: true });
  expect(done.error?.message).toBeUndefined();
  const [queue] = await t.rows("SELECT version FROM app.queues WHERE id = $1", [w.queue]);
  return { ...w, version: queue?.version as number };
};
const requests = () =>
  "SELECT id, post_id, state FROM app.approval_requests WHERE post_id = ANY ($1) ORDER BY id";

describe("a covered post that moves", () => {
  it("is counted before anything moves, and waits for approval again once confirmed", async () => {
    const w = await covered();
    const asked = await arrange(t, w, swap(w, 0, 1));
    expect(said(asked)).toContain("approval_reset_needs_confirm");
    expect((asked.error as { detail?: string } | undefined)?.detail).toBe("1");
    expect(await standing(t, w)).toEqual(untouched(w));
    const [queue] = await t.rows("SELECT version FROM app.queues WHERE id = $1", [w.queue]);
    expect(queue?.version).toBe(w.version);
    const done = await arrange(t, w, swap(w, 0, 1), { confirm: true });
    expect(done.error?.message).toBeUndefined();
    expect(await standing(t, w)).toEqual([at(post(w, 1).slot, "needs_approval"), at(post(w, 0).slot)]);
  });
});

// Two queued posts by someone who needs approval to move them, the first also going out on a channel the queue does not
// hold, at a time of its own.
const staysBehind = async () => {
  const w = await queueWorld(t, 2);
  await t.admin(async (admin) => {
    await plantPolicy(admin, w.ws, {
      steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] }],
    });
    await markNeedsApproval(admin, w.ws, U.editor);
  });
  // Written by someone who needs nobody's approval, so only the marked person's move would hold it.
  const ids = w.posts.map((one) => one.post);
  await force(t, "UPDATE app.posts SET author_id = $2, origin_principal = $2 WHERE id = ANY ($1)", [
    ids,
    U.admin,
  ]);
  await force(t, "UPDATE app.post_versions SET created_by = $2 WHERE post_id = ANY ($1)", [ids, U.admin]);
  const channel = await t.admin((admin) => plantChannel(admin, w.ws));
  await force(
    t,
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, due_tz, local_due)
     SELECT workspace_id, post_id, $2, schedule_state, due_at + interval '3 hours', 'UTC',
       local_due + interval '3 hours' FROM app.post_variants WHERE id = $1`,
    [post(w, 0).variant, channel],
  );
  return w;
};
// Every time, slot and state of the workspace, and the queue's version.
const everything = (w: QueueWorld) =>
  t.rows(
    `SELECT v.id, v.due_at, v.schedule_state, p.queue_slot_at, k.slot_at, q.version
       FROM app.post_variants AS v JOIN app.posts AS p ON p.id = v.post_id
       LEFT JOIN app.queue_slot_claims AS k ON k.post_id = p.id
       LEFT JOIN app.queues AS q ON q.id = p.queue_id
     WHERE v.workspace_id = $1 ORDER BY v.id`,
    [w.ws],
  );

describe("a move that leaves another channel of the post behind", () => {
  it.each([
    { said: "without the confirmation", confirm: false },
    { said: "with it", confirm: true },
  ])("is refused for the whole post, $said, and nothing moves", async ({ confirm }) => {
    const w = await staysBehind();
    const before = await everything(w);
    const answer = await arrange(t, w, swap(w, 0, 1), { confirm });
    expect(said(answer)).toContain("approval_whole_post");
    expect(await everything(w)).toEqual(before);
  });
});

describe("the requests of two waiting posts when the queue is arranged", () => {
  it("leaves the request of a post the call names but does not move", async () => {
    const w = await bothWaiting();
    const ids = [post(w, 0).post, post(w, 1).post];
    const open = (await t.rows(requests(), [ids])).find((row) => row.post_id === ids[1]);
    const free = later(post(w, 1).slot, 1);
    const moves: Move[] = [
      [ids[0] as string, free],
      [ids[1] as string, post(w, 0).slot],
    ];
    expect((await arrange(t, w, moves, { confirm: true })).error?.message).toBeUndefined();
    const after = await t.rows(requests(), [ids]);
    expect(after.filter((row) => row.post_id === ids[1])).toEqual([open]);
  });

  it("names each post in the event of its own withdrawn request when two change places", async () => {
    const w = await bothWaiting();
    const ids = [post(w, 0).post, post(w, 1).post];
    const back: Move[] = [
      [ids[0] as string, post(w, 0).slot],
      [ids[1] as string, post(w, 1).slot],
    ];
    expect((await arrange(t, w, back, { confirm: true })).error?.message).toBeUndefined();
    const named = await t.rows(
      `SELECT r.post_id, o.payload ->> 'post_id' AS named FROM app.outbox AS o
         JOIN app.approval_requests AS r ON r.id::text = o.payload ->> 'request_id'
       WHERE o.workspace_id = $1 AND o.type = 'approval.withdrawn'`,
      [w.ws],
    );
    expect(named.filter((row) => row.named !== row.post_id)).toEqual([]);
    expect(named.length).toBeGreaterThanOrEqual(2);
  });
});
