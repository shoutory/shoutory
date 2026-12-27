import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, LEDGER } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantOperation,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

// A post no target of which ever had an operation can be discarded: the row stays, marked deleted, and nothing reads
// it or admits it again. A post that was ever published or tried is deleted through the provider, never discarded.
const t = approvalDb();

const DISCARD = "SELECT * FROM app.post_discard($1, $2, $3)";
const discard = (user: string, ws: string, post: string, version: string) =>
  t.exec(seat(user, ws), DISCARD, [ws, post, version]);
const postRow = async (post: string) =>
  (await t.rows("SELECT deleted_at FROM app.posts WHERE id = $1", [post]))[0];

async function draftPost(state: "draft" | "scheduled" = "draft") {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    return { ws, ...(await plantPost(client, ws, { state })) };
  });
}
type Drafted = Awaited<ReturnType<typeof draftPost>>;

describe("post_discard: what it does", () => {
  it("soft-deletes a never-published post, keeps its versions and withdraws its open approval", async () => {
    const p = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const { policy, plan } = await plantPolicy(client, ws);
      const planted = await plantPost(client, ws);
      const request = await plantRequest(client, ws, { planted, policy, plan });
      return { ws, request, ...planted };
    });
    expect((await discard(U.editor, p.ws, p.post, p.version)).error).toBeUndefined();
    expect((await postRow(p.post))?.deleted_at).not.toBeNull();
    const versions = "SELECT count(*)::int AS n FROM app.post_versions WHERE post_id = $1";
    expect(await t.rows(versions, [p.post])).toEqual([{ n: 1 }]);
    const sql = "SELECT state FROM app.approval_requests WHERE id = $1";
    expect(await t.rows(sql, [p.request])).toEqual([{ state: "withdrawn" }]);
  });

  it("discards a post whose only send was cancelled", async () => {
    const p = await draftPost("scheduled");
    const planted = {
      variant: p.variants[0] as string,
      channel: p.channels[0] as string,
      state: "cancelled",
    };
    await t.admin((client) => plantOperation(client, p.ws, planted));
    expect((await discard(U.editor, p.ws, p.post, p.version)).error).toBeUndefined();
    expect((await postRow(p.post))?.deleted_at).not.toBeNull();
  });

  it("discards a scheduled post with no operation, and admission skips it while a twin is admitted", async () => {
    const s = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const channel = (await plantPost(client, ws, { state: "draft" })).channels[0] as string;
      const o = { state: "scheduled" as const, channels: [channel], dueInSeconds: 60 };
      return { ws, gone: await plantPost(client, ws, o), twin: await plantPost(client, ws, o) };
    });
    expect((await discard(U.editor, s.ws, s.gone.post, s.gone.version)).error).toBeUndefined();
    const sql = "SELECT variant_id FROM app.admit_due_targets(50, $1::jsonb)";
    const admitted = await t.exec(LEDGER, sql, [FACTS], "worker");
    expect(admitted.error).toBeUndefined();
    const variants = admitted.rows.map((row) => row.variant_id);
    expect(variants).toContain(s.twin.variants[0]);
    expect(variants).not.toContain(s.gone.variants[0]);
  });
});

describe("post_discard: what it releases", () => {
  it("frees the queue slot the post held", async () => {
    const p = await draftPost("scheduled");
    await t.admin(async (client) => {
      const queue = (
        await client.query(
          "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'discard-queue', 'UTC') RETURNING id",
          [p.ws],
        )
      ).rows[0].id as string;
      const slot = new Date(Date.now() + 3_600_000);
      await client.query(
        "INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ($1, $2, $3, $4)",
        [p.ws, queue, slot, p.post],
      );
      await client.query("UPDATE app.posts SET queue_id = $2, queue_slot_at = $3 WHERE id = $1", [
        p.post,
        queue,
        slot,
      ]);
    });
    expect((await discard(U.editor, p.ws, p.post, p.version)).error).toBeUndefined();
    expect(await t.rows("SELECT 1 FROM app.queue_slot_claims WHERE post_id = $1", [p.post])).toEqual([]);
    expect(await t.rows("SELECT queue_slot_at FROM app.posts WHERE id = $1", [p.post])).toEqual([
      { queue_slot_at: null },
    ]);
  });
});

describe("post_discard: what it refuses", () => {
  it.each(["failed", "published"])(
    "refuses with has_operations when a target ever had an operation in state %s",
    async (state) => {
      const p = await draftPost("scheduled");
      const planted = { variant: p.variants[0] as string, channel: p.channels[0] as string, state };
      await t.admin((client) => plantOperation(client, p.ws, planted));
      const answer = await discard(U.editor, p.ws, p.post, p.version);
      expect(answer.error?.code).toBe("SH409");
      expect(answer.error?.message).toContain("has_operations");
      expect((await postRow(p.post))?.deleted_at).toBeNull();
    },
  );

  it("refuses with recurrence_template a post that a recurrence rule uses as its template, and keeps it", async () => {
    const p = await draftPost();
    await t.admin((client) =>
      client.query(
        `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
         VALUES ($1, $2, 'Daily', 'FREQ=DAILY', '09:00', 'UTC', current_date, $3)`,
        [p.ws, p.post, U.editor],
      ),
    );
    const answer = await discard(U.editor, p.ws, p.post, p.version);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH409", "post: recurrence_template"]);
    expect((await postRow(p.post))?.deleted_at).toBeNull();
  });

  it("leaves the post alone when the version is stale", async () => {
    const p = await draftPost();
    const answer = await discard(U.editor, p.ws, p.post, randomUUID());
    expect(answer.error?.message ?? "").not.toContain("has_operations");
    expect((await postRow(p.post))?.deleted_at).toBeNull();
  });

  it.each([
    ["an id that never existed", async (p: Drafted) => [p.ws, randomUUID(), p.version]],
    [
      "a post of another workspace",
      async (p: Drafted) => {
        const foreign = await draftPost();
        return [p.ws, foreign.post, foreign.version];
      },
    ],
  ])("refuses %s as an unknown post", async (_label, args) => {
    const p = await draftPost();
    const [ws, post, version] = (await args(p)) as [string, string, string];
    expect((await discard(U.editor, ws, post, version)).error?.code).toBe("42501");
  });

  it("refuses a Viewer like post_delete does", async () => {
    const p = await draftPost();
    expect((await discard(U.viewer, p.ws, p.post, p.version)).error?.code).toBe("42501");
    expect((await postRow(p.post))?.deleted_at).toBeNull();
  });
});
