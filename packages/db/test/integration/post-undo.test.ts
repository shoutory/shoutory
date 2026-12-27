import { describe, expect, it } from "vitest";
import { approvalDb, LEDGER } from "../support/approval-db.js";
import {
  markAsked,
  plantChannel,
  plantOperation,
  plantPolicy,
  plantRequest,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { force, markHeld, markOf, operationsOf, queuedBehind, said, statesOf } from "../support/hold-seed.js";
import { U } from "../support/members-seed.js";
import { at, type QueueWorld, queueWorld, standing } from "../support/queue-seed.js";
import { openTx } from "../support/race.js";

// Deleting many posts, one transaction each, and taking a delete back within ten minutes.
const t = approvalDb();

const DISCARD = "SELECT app.post_bulk_discard($1::uuid, $2::uuid) AS outcome";
const UNDO = "SELECT * FROM app.post_undiscard($1::uuid, $2::uuid)";
const CLAIM = "SELECT id FROM app.claim_operations('publish.approval-floor', 100, 'undo-test')";

const placeOf = async (w: QueueWorld) =>
  (await t.rows("SELECT queue_id, queue_slot_at FROM app.posts WHERE id = $1", [post(w).post]))[0];
// A send waiting in the given state, with nothing done by it yet.
const stopped = async (w: QueueWorld, state: string) => {
  await sending(w, "pending");
  await force(
    t,
    `UPDATE app.operations SET state = $2,
       blocked_since = CASE WHEN $2 = 'blocked_reconnect' THEN now() END,
       reason_code = CASE WHEN $2 = 'blocked_reconnect' THEN 'pending' END WHERE variant_id = $1`,
    [post(w).variant, state],
  );
};
const post = (w: QueueWorld) => w.posts[0] as QueueWorld["posts"][number];
const discard = (w: QueueWorld, user: string = U.editor) =>
  t.exec(seat(user, w.ws), DISCARD, [w.ws, post(w).post]);
const undo = (w: QueueWorld, user: string = U.editor) => t.exec(seat(user, w.ws), UNDO, [w.ws, post(w).post]);
const deleted = async (w: QueueWorld, user: string = U.editor) => {
  expect((await discard(w, user)).error?.message).toBeUndefined();
};
const isDeleted = async (w: QueueWorld) =>
  (await t.rows("SELECT deleted_at IS NOT NULL AS gone FROM app.posts WHERE id = $1", [post(w).post]))[0]
    ?.gone;
const stateOf = async (w: QueueWorld) => (await standing(t, w))[0];
// A send that was admitted, with its variant where the ledger leaves it.
const sending = async (w: QueueWorld, state: string) => {
  await t.admin((admin) =>
    plantOperation(admin, w.ws, { variant: post(w).variant, channel: w.channel, state }),
  );
  await force(t, "UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [
    post(w).variant,
  ]);
};

describe("a bulk delete", () => {
  it.each<[string, string]>([
    ["claimed", "post_in_flight"],
    ["processing", "post_in_flight"],
    ["provider_accepted", "post_in_flight"],
    ["dispatching", "post_in_flight"],
    ["unknown_external_state", "post_unknown_state"],
    ["reconciling", "post_unknown_state"],
    ["unverified", "post_unknown_state"],
    ["superseded_after_unknown_outcome", "post_unknown_state"],
  ])("of a post whose send is %s is refused: %s", async (state, reason) => {
    const w = await queueWorld(t, 1);
    await sending(w, state);
    expect(said(await discard(w))).toContain(reason);
    expect([await isDeleted(w), await statesOf(t, post(w).variant)]).toEqual([false, [state]]);
  });

  it.each(["pending", "retry_wait", "paused"])("cancels a send that is %s with the delete", async (state) => {
    const w = await queueWorld(t, 1);
    await sending(w, state);
    expect((await discard(w)).error?.message).toBeUndefined();
    expect([await isDeleted(w), await statesOf(t, post(w).variant)]).toEqual([true, ["cancelled"]]);
  });

  it("that meets a claim waits for it and is refused", async () => {
    const w = await queueWorld(t, 1, 200);
    await t.admit();
    await force(
      t,
      "UPDATE app.operations SET due_at = now(), next_attempt_at = now() WHERE variant_id = $1",
      [post(w).variant],
    );
    const ledger = await openTx(t.pool("worker"), LEDGER);
    const person = await openTx(t.pool("app"), seat(U.editor, w.ws));
    try {
      await ledger.query(CLAIM);
      const ended = await queuedBehind(t, ledger, person, DISCARD, [w.ws, post(w).post]);
      expect(ended.error).toContain("post_in_flight");
    } finally {
      for (const client of [ledger, person]) {
        await client.query("ROLLBACK");
        client.release();
      }
    }
    expect(await isDeleted(w)).toBe(false);
    expect((await operationsOf(t, post(w).variant)).map((op) => op.state)).toEqual(["claimed"]);
  });
});

describe("who a bulk delete is refused to", () => {
  it("of another workspace's post is refused and nothing is deleted", async () => {
    const w = await queueWorld(t, 1);
    const other = await queueWorld(t, 1);
    const answer = await t.exec(seat(U.editor, other.ws), DISCARD, [other.ws, post(w).post]);
    expect(answer.error?.code).toBe("42501");
    expect(await isDeleted(w)).toBe(false);
  });

  it("by someone who may not edit is refused and nothing is deleted", async () => {
    const w = await queueWorld(t, 1);
    expect((await discard(w, U.viewer)).error?.code).toBe("42501");
    expect(await isDeleted(w)).toBe(false);
  });
});

describe("undoing a bulk delete", () => {
  it("gives a post with no send its time and slot back", async () => {
    const w = await queueWorld(t, 1);
    await deleted(w);
    expect((await undo(w)).rows[0]?.outcome).toBe("restored");
    expect([await isDeleted(w), await stateOf(w)]).toEqual([false, at(post(w).slot)]);
  });

  it.each(["pending", "blocked_reconnect", "needs_human"])(
    "gives a post whose %s send was cancelled back as a draft",
    async (state) => {
      const w = await queueWorld(t, 1);
      await stopped(w, state);
      await deleted(w);
      expect((await undo(w)).rows[0]?.outcome).toBe("restored_as_draft");
      expect((await stateOf(w))?.state).toBe("draft");
    },
  );

  it("puts a post of a paused queue back into it when it holds no slot", async () => {
    const w = await queueWorld(t, 1);
    await force(t, "UPDATE app.posts SET queue_slot_at = NULL WHERE id = $1", [post(w).post]);
    await force(t, "DELETE FROM app.queue_slot_claims WHERE post_id = $1", [post(w).post]);
    await deleted(w);
    expect((await undo(w)).rows[0]?.outcome).toBe("restored");
    expect(await placeOf(w)).toEqual({ queue_id: w.queue, queue_slot_at: null });
  });

  it("keeps the hold a client put on it", async () => {
    const w = await queueWorld(t, 1);
    await t.admin((admin) => markHeld(admin, post(w).variant, U.approver));
    await deleted(w);
    expect((await undo(w)).error?.message).toBeUndefined();
    expect((await markOf(t, post(w).variant)).held_at).not.toBeNull();
  });
});

describe("an undo that cannot give everything back", () => {
  it("gives back a draft when another post took the slot meanwhile", async () => {
    const w = await queueWorld(t, 1);
    await deleted(w);
    await force(
      t,
      `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
       VALUES ($1, $2, $3, uuidv7())`,
      [w.ws, w.queue, post(w).slot],
    );
    expect((await undo(w)).rows[0]).toEqual({ outcome: "restored_as_draft", gone: "slot_taken" });
    expect([await isDeleted(w), (await stateOf(w))?.state]).toEqual([false, "draft"]);
  });

  it("gives back a draft when the time has passed meanwhile", async () => {
    const w = await queueWorld(t, 1);
    await deleted(w);
    await force(t, "UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE id = $1", [
      post(w).variant,
    ]);
    expect((await undo(w)).rows[0]).toEqual({ outcome: "restored_as_draft", gone: "time_passed" });
    expect((await stateOf(w))?.state).toBe("draft");
  });

  it("asks for approval again when a policy covers the post now", async () => {
    const w = await queueWorld(t, 1);
    await deleted(w);
    await t.admin(async (admin) => {
      await plantPolicy(admin, w.ws);
      await markAsked(admin, post(w).post, U.editor);
    });
    expect((await undo(w)).rows[0]?.outcome).toBe("needs_approval");
    expect((await stateOf(w))?.state).toBe("needs_approval");
    expect(
      await t.rows("SELECT state, requested_by FROM app.approval_requests WHERE post_id = $1", [
        post(w).post,
      ]),
    ).toEqual([{ state: "open", requested_by: U.editor }]);
  });
});

describe("an undo of a post that was sent before", () => {
  // A hold, a failure or a miss leaves a finished send behind, and the post was scheduled again after it.
  const sentBefore = async (w: QueueWorld, state: string) => {
    await t.admin((admin) =>
      plantOperation(admin, w.ws, { variant: post(w).variant, channel: w.channel, state }),
    );
  };

  it.each(["cancelled", "failed", "missed"])(
    "gives the time and slot back after a %s send",
    async (state) => {
      const w = await queueWorld(t, 1);
      await sentBefore(w, state);
      await deleted(w);
      expect((await undo(w)).rows[0]?.outcome).toBe("restored");
      expect(await stateOf(w)).toEqual(at(post(w).slot));
    },
  );

  it("gives back a draft when that time has passed", async () => {
    const w = await queueWorld(t, 1);
    await sentBefore(w, "cancelled");
    await deleted(w);
    await force(t, "UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE id = $1", [
      post(w).variant,
    ]);
    expect((await undo(w)).rows[0]).toEqual({ outcome: "restored_as_draft", gone: "time_passed" });
    expect((await stateOf(w))?.state).toBe("draft");
  });

  it("asks for approval again when a policy covers it now", async () => {
    const w = await queueWorld(t, 1);
    await sentBefore(w, "cancelled");
    await deleted(w);
    await t.admin(async (admin) => {
      await plantPolicy(admin, w.ws);
      await markAsked(admin, post(w).post, U.editor);
    });
    expect((await undo(w)).rows[0]?.outcome).toBe("needs_approval");
  });
});

// A post sent for approval and waiting, with a policy of the given approvers.
const waiting = async (approvers: string[] = [U.approver]) => {
  const w = await queueWorld(t, 1);
  await t.admin(async (admin) => {
    const plan = [{ step_no: 1, kind: "members" as const, min_approvals: 1, approvers }];
    await plantPolicy(admin, w.ws, { steps: plan });
    await markAsked(admin, post(w).post, U.editor);
  });
  await force(t, "UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE id = $1", [
    post(w).variant,
  ]);
  return w;
};
const inDraft = async (w: QueueWorld) => {
  expect([await isDeleted(w), (await stateOf(w))?.state]).toEqual([false, "draft"]);
  expect(await placeOf(w)).toEqual({ queue_id: null, queue_slot_at: null });
  expect(await t.rows("SELECT 1 FROM app.queue_slot_claims WHERE post_id = $1", [post(w).post])).toEqual([]);
};

describe("an undo of a post that waited for approval", () => {
  it("never lets it out once the policy is off: the approval it waited for has ended", async () => {
    const w = await waiting();
    await deleted(w);
    await t.admin(async (admin) => {
      await admin.query("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [w.ws]);
      await admin.query("SELECT app.approval_deactivate_apply($1)", [w.ws]);
    });
    expect((await undo(w)).rows[0]).toEqual({ outcome: "restored_as_draft", gone: "approval_ended" });
    await inDraft(w);
  });

  it("does not send a post whose approval was taken back while it was deleted", async () => {
    const w = await queueWorld(t, 1);
    await deleted(w);
    // What taking an approval back does to its target; no policy is on by the time of the undo.
    await force(t, "UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE id = $1", [
      post(w).variant,
    ]);
    expect((await undo(w)).rows[0]).toEqual({ outcome: "restored_as_draft", gone: "approval_ended" });
    await inDraft(w);
  });

  it("leaves a target that lost its time meanwhile as the draft it is", async () => {
    const w = await waiting();
    await deleted(w);
    // What removing the author does to the waiting targets of a deleted post.
    await t.admin((admin) =>
      admin.query("SELECT app.approval_variants_to_draft($1, $2, $3::uuid[])", [
        w.ws,
        post(w).post,
        [post(w).variant],
      ]),
    );
    expect((await undo(w)).rows[0]).toEqual({ outcome: "restored_as_draft", gone: null });
    await inDraft(w);
  });
});

describe("an undo of a waiting post that nobody can approve any more", () => {
  it("gives back a draft when nobody is left to approve it", async () => {
    const w = await waiting();
    await deleted(w);
    await force(t, "DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
      w.ws,
      U.approver,
    ]);
    expect((await undo(w)).rows[0]).toEqual({ outcome: "restored_as_draft", gone: "no_approver" });
    await inDraft(w);
  });

  it("gives back drafts when its targets wait on different versions, which no request can cover", async () => {
    const w = await waiting();
    await t.admin(async (admin) => {
      const version = await plantVersion(admin, w.ws, post(w).post, 2, U.editor);
      const channel = await plantChannel(admin, w.ws);
      await admin.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, local_due, due_tz, due_at,
           frozen_version_id)
         VALUES ($1, $2, $3, 'needs_approval', now() + interval '1 day', 'UTC', now() + interval '1 day', $4)`,
        [w.ws, post(w).post, channel, version],
      );
    });
    await deleted(w);
    expect((await undo(w)).rows[0]).toEqual({ outcome: "restored_as_draft", gone: "no_approver" });
    await inDraft(w);
    expect(
      await t.rows("SELECT DISTINCT schedule_state FROM app.post_variants WHERE post_id = $1", [
        post(w).post,
      ]),
    ).toEqual([{ schedule_state: "draft" }]);
  });
});

describe("what a bulk delete cancels and leaves", () => {
  it.each(["blocked_reconnect", "needs_human"])("cancels a send that is %s with no effect", async (state) => {
    const w = await queueWorld(t, 1);
    await stopped(w, state);
    expect((await discard(w)).error?.message).toBeUndefined();
    expect([await isDeleted(w), await statesOf(t, post(w).variant)]).toEqual([true, ["cancelled"]]);
  });

  it("is refused for a send that needs a person and may have gone out", async () => {
    const w = await queueWorld(t, 1);
    await sending(w, "needs_human");
    await force(t, "UPDATE app.operations SET effect = 'possible' WHERE variant_id = $1", [post(w).variant]);
    expect(said(await discard(w))).toContain("post_in_flight");
    expect(await isDeleted(w)).toBe(false);
  });

  it("is refused for a post with a published part", async () => {
    const w = await queueWorld(t, 1);
    await sending(w, "published");
    await force(t, "UPDATE app.operations SET effect = 'confirmed' WHERE variant_id = $1", [post(w).variant]);
    expect(said(await discard(w))).toContain("post_published");
    expect(await isDeleted(w)).toBe(false);
  });
});

describe("the record an undo reads", () => {
  const READ = "SELECT post_id FROM app.post_undo ORDER BY post_id";

  it("is read by its own workspace only", async () => {
    const [mine, theirs] = [await queueWorld(t, 1), await queueWorld(t, 1)];
    await deleted(mine);
    await deleted(theirs);
    const seen = await t.exec(seat(U.editor, mine.ws), READ, []);
    expect(seen.rows).toEqual([{ post_id: post(mine).post }]);
  });

  it("is removed by the daily purge once it has expired, and only then", async () => {
    const [old, fresh] = [await queueWorld(t, 1), await queueWorld(t, 1)];
    await deleted(old);
    await deleted(fresh);
    await force(t, "UPDATE app.post_undo SET expires_at = now() - interval '2 days' WHERE post_id = $1", [
      post(old).post,
    ]);
    const purged = await t.exec(null, "SELECT * FROM app.purge_expired('app.post_undo')", [], "worker");
    expect(purged.error?.message).toBeUndefined();
    expect(
      await t.rows("SELECT post_id FROM app.post_undo WHERE post_id = ANY ($1)", [
        [post(old).post, post(fresh).post],
      ]),
    ).toEqual([{ post_id: post(fresh).post }]);
  });
});

describe("who and when an undo is allowed", () => {
  it("is refused after ten minutes", async () => {
    const w = await queueWorld(t, 1);
    await deleted(w);
    await force(t, "UPDATE app.post_undo SET expires_at = now() - interval '1 second' WHERE post_id = $1", [
      post(w).post,
    ]);
    expect(said(await undo(w))).toContain("undo_expired");
    expect(await isDeleted(w)).toBe(true);
  });

  it("works once: the second answers that there is nothing to undo", async () => {
    const w = await queueWorld(t, 1);
    await deleted(w);
    await undo(w);
    expect(said(await undo(w))).toContain("nothing_to_undo");
    expect([await isDeleted(w), await stateOf(w)]).toEqual([false, at(post(w).slot)]);
  });

  it("may be done by another member who may delete the post, and by no one who may not", async () => {
    const w = await queueWorld(t, 1);
    await deleted(w, U.admin);
    expect((await undo(w, U.viewer)).error?.code).toBe("42501");
    expect(await isDeleted(w)).toBe(true);
    expect((await undo(w, U.editor)).error?.message).toBeUndefined();
    expect(await isDeleted(w)).toBe(false);
  });

  it("does not bring back the approval the delete ended", async () => {
    const w = await queueWorld(t, 1);
    const request = await t.admin(async (admin) => {
      const plan = [{ step_no: 1, kind: "members" as const, min_approvals: 1, approvers: [U.approver] }];
      const { policy } = await plantPolicy(admin, w.ws, { steps: plan });
      await markAsked(admin, post(w).post, U.editor);
      const [version] = (
        await admin.query("SELECT current_version_id AS id FROM app.posts WHERE id = $1", [post(w).post])
      ).rows;
      const planted = { post: post(w).post, version: version.id, variants: [post(w).variant], channels: [] };
      return plantRequest(admin, w.ws, { planted, policy, plan });
    });
    const ended = () => t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [request]);
    await deleted(w);
    expect(await ended()).toEqual([{ state: "withdrawn" }]);
    await undo(w);
    expect(await ended()).toEqual([{ state: "withdrawn" }]);
  });
});
