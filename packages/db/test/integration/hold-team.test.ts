import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, LEDGER } from "../support/approval-db.js";
import { seat } from "../support/approval-seed.js";
import { approvedByClient, type HeldWorld, hold, release } from "../support/hold-seed.js";
import { U } from "../support/members-seed.js";

// What the team is told once a client puts a post on hold: the event, the notice, the calendar and the activity.
const t = approvalDb();

async function heldWorld(): Promise<HeldWorld> {
  const w = await approvedByClient(t);
  expect((await hold(t, w)).error?.message).toBeUndefined();
  return w;
}

const events = (ws: string) =>
  t.rows("SELECT id, payload FROM app.outbox WHERE workspace_id = $1 AND type = 'post.held_by_client'", [ws]);

async function fanOut(w: HeldWorld) {
  const outbox = randomUUID();
  const answer = await t.exec(
    LEDGER,
    "SELECT app.notification_fan_out('post.held_by_client', $1, $2, $3::jsonb) AS written",
    [outbox, w.ws, JSON.stringify({ post_id: w.post })],
    "worker",
  );
  expect(answer.error?.message).toBeUndefined();
  return t.rows(
    "SELECT user_id, kind, level, subject_id FROM app.notifications WHERE source_outbox_id = $1 ORDER BY user_id",
    [outbox],
  );
}

describe("the event of a hold", () => {
  it("names the post once, and a refused hold writes none", async () => {
    const w = await heldWorld();
    expect((await events(w.ws)).map((row) => row.payload)).toEqual([{ post_id: w.post }]);
    expect((await hold(t, w)).error?.message).toContain("already_on_hold");
    expect(await events(w.ws)).toHaveLength(1);
  });
});

describe("the notice of a hold", () => {
  const told = (w: HeldWorld, user: string) => ({
    user_id: user,
    kind: "client_hold",
    level: "held",
    subject_id: w.post,
  });

  it("goes to the author of the post", async () => {
    const w = await heldWorld();
    expect(await fanOut(w)).toEqual([told(w, U.editor)]);
  });

  it("goes to the owner and admins when no member wrote the post", async () => {
    const w = await heldWorld();
    await t.rows("UPDATE app.posts SET author_kind = 'service' WHERE id = $1", [w.post]);
    const rows = await fanOut(w);
    expect(rows).toContainEqual(told(w, U.owner));
    expect(rows.map((row) => row.user_id)).not.toContain(U.editor);
  });

  it("goes to the person behind the agent that made the post", async () => {
    const w = await heldWorld();
    const [key] = await t.rows(
      `INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, never_expires_reason,
         created_by_actor_ref)
       SELECT organization_id, upper(substr(md5($3), 1, 16)), sha256(convert_to($3, 'UTF8')), 'hold key',
         ARRAY['posts:create'], 'a key planted for a test', $2 FROM app.workspaces WHERE id = $1 RETURNING id`,
      [w.ws, U.editor, randomUUID()],
    );
    await t.rows(
      "UPDATE app.posts SET author_kind = 'service', author_id = $2, origin_principal = $2 WHERE id = $1",
      [w.post, key?.id],
    );
    expect(await fanOut(w)).toEqual([told(w, U.editor)]);
  });

  it("goes to the owner and admins when the author is suspended", async () => {
    const w = await heldWorld();
    const suspend = 'UPDATE auth."user" SET suspended_at = $2 WHERE id = $1';
    await t.rows(suspend, [U.editor, new Date()]);
    const rows = await fanOut(w);
    await t.rows(suspend, [U.editor, null]);
    expect(rows).toContainEqual(told(w, U.owner));
    expect(rows.map((row) => row.user_id)).not.toContain(U.editor);
  });
});

describe("what the team reads of a hold", () => {
  const reason = async (w: HeldWorld) =>
    (await t.rows("SELECT hold_reason FROM app.calendar_items_v WHERE variant_id = $1", [w.variant]))[0]
      ?.hold_reason;
  const activity = async (w: HeldWorld) =>
    (
      await t.exec(seat(U.editor, w.ws), "SELECT action FROM app.post_activity($1, $2, now())", [
        w.ws,
        w.post,
      ])
    ).rows.map((row) => row.action);

  it("is on the calendar while it lasts, and in the activity of the post", async () => {
    const w = await heldWorld();
    expect(await reason(w)).toBe("held_client");
    expect(await activity(w)).toContain("post.held");
    expect((await release(t, w)).error?.message).toBeUndefined();
    expect(await reason(w)).not.toBe("held_client");
  });
});
