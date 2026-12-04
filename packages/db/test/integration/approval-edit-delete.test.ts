import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import { freshWorkspace, plantPolicy, plantPost, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

// A published post of an editor under a policy; `deletes` says whether the policy asks approval for deletes.
async function publishedPost(deletes: boolean, ageSeconds = 300) {
  return t.admin(async (client: Client) => {
    const ws = await freshWorkspace(client);
    await plantPolicy(client, ws, { deletes });
    const planted = await plantPost(client, ws, { state: "scheduled" });
    const variant = planted.variants[0] as string;
    const channel = planted.channels[0] as string;
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE app.post_variants SET schedule_state = 'settled', presence = 'present', external_id = 'remote-1',
         published_at = now() - make_interval(secs => $2::float8) WHERE id = $1`,
      [variant, ageSeconds],
    );
    await client.query("UPDATE app.posts SET status = 'published' WHERE id = $1", [planted.post]);
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
         frozen_snapshot_hash, requested_by, lease_seconds, fencing_token, part_index)
       VALUES ($1, $2, $3, 'approval-floor', 'publish.approval-floor', 'publish', 'published', 'confirmed', 'S',
         now() - interval '2 minutes', now() - interval '1 minute', now() + interval '2 hours', $4, $5,
         decode(repeat('ab', 32), 'hex'), $6, 60, 1, 0)`,
      [ws, variant, channel, `pub-${randomBytes(6).toString("hex")}`, planted.version, U.editor],
    );
    await client.query("COMMIT");
    return { ws, post: planted.post, version: planted.version, variant, channel };
  });
}
type Published = Awaited<ReturnType<typeof publishedPost>>;

const edit = (p: Published, text: string, facts = FACTS) =>
  t.exec(seat(U.editor, p.ws), "SELECT * FROM app.post_edit($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8)", [
    p.ws,
    p.post,
    p.version,
    JSON.stringify({ draft: { variants: [{ channel_id: p.channel, post_type: "text", text }] } }),
    randomBytes(32),
    facts,
    requestId(),
    IP,
  ]);
const remove = (p: Published, facts = FACTS) =>
  t.exec(seat(U.editor, p.ws), "SELECT * FROM app.post_delete($1, $2, $3, NULL::uuid[], $4::jsonb, $5, $6)", [
    p.ws,
    p.post,
    p.version,
    facts,
    requestId(),
    IP,
  ]);
const approve = (p: Published, request: string, facts = FACTS) =>
  t.exec(
    seat(U.approver, p.ws),
    "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)",
    [p.ws, request, facts, requestId(), IP],
  );

const operationsOf = (p: Published, kind: string) =>
  t.rows(
    "SELECT id, state, approval_grant_id FROM app.operations WHERE variant_id = $1 AND kind = $2 ORDER BY created_at",
    [p.variant, kind],
  );
const variantOf = async (p: Published) =>
  (await t.rows("SELECT text FROM app.post_variants WHERE id = $1", [p.variant]))[0];
const postOf = async (p: Published) =>
  (await t.rows("SELECT current_version_id FROM app.posts WHERE id = $1", [p.post]))[0];
const requestOf = async (id: string) =>
  (await t.rows("SELECT kind, state, version_id FROM app.approval_requests WHERE id = $1", [id]))[0];
const grantsOf = (p: Published) =>
  t.rows(
    "SELECT id, kind, consumed_by_operation_id, revoked_at FROM app.approval_grants WHERE workspace_id = $1",
    [p.ws],
  );

describe("an edit of a published covered post", () => {
  it("opens an edit request on a new version, leaves the live variant untouched and creates no operation until the final approval applies it and admits the operation with the edit grant", async () => {
    const p = await publishedPost(true);
    const asked = await edit(p, "the edited text");
    expect(asked.error).toBeUndefined();
    const [row] = asked.rows;
    expect([row?.outcome, row?.operation_ids]).toEqual(["needs_approval", []]);
    const request = row?.approval_request_id as string;
    expect(await requestOf(request)).toMatchObject({
      kind: "edit",
      state: "open",
      version_id: row?.version_id,
    });
    expect([(await variantOf(p))?.text, (await postOf(p))?.current_version_id]).toEqual(["", p.version]);
    expect(await operationsOf(p, "edit")).toEqual([]);

    expect((await approve(p, request)).error).toBeUndefined();
    const [operation] = await operationsOf(p, "edit");
    const [grant] = await grantsOf(p);
    expect([(await variantOf(p))?.text, (await postOf(p))?.current_version_id]).toEqual([
      "the edited text",
      row?.version_id,
    ]);
    expect([operation?.approval_grant_id, grant?.kind, grant?.consumed_by_operation_id]).toEqual([
      grant?.id,
      "edit",
      operation?.id,
    ]);
    expect((await requestOf(request))?.state).toBe("approved");
  });

  it("a second covered edit ends the first edit request and its grant", async () => {
    const p = await publishedPost(true);
    const first = (await edit(p, "first text")).rows[0];
    const second = (await edit(p, "second text")).rows[0];
    expect((await requestOf(first?.approval_request_id as string))?.state).toBe("withdrawn");
    expect((await requestOf(second?.approval_request_id as string))?.state).toBe("open");
  });
});

describe("a covered delete needs a delete grant when deletes_need_approval is on and none when it is off", () => {
  it("on: the delete waits for a request and the final approval admits it with the grant", async () => {
    const p = await publishedPost(true);
    const asked = (await remove(p)).rows[0];
    expect(asked?.outcome).toBe("needs_approval");
    expect(await operationsOf(p, "delete")).toEqual([]);
    expect((await approve(p, asked?.approval_request_id as string)).error).toBeUndefined();
    const [operation] = await operationsOf(p, "delete");
    const [grant] = await grantsOf(p);
    expect([grant?.kind, operation?.approval_grant_id, grant?.consumed_by_operation_id]).toEqual([
      "delete",
      grant?.id,
      operation?.id,
    ]);
  });

  it("off: the delete is admitted at once, with no request and no grant", async () => {
    const p = await publishedPost(false);
    const done = (await remove(p)).rows[0];
    expect([done?.outcome, done?.approval_request_id]).toEqual(["ok", null]);
    const [operation] = await operationsOf(p, "delete");
    expect([operation?.approval_grant_id, await grantsOf(p)]).toEqual([null, []]);
  });
});

describe("the final approval checks the provider facts it is given", () => {
  const WITHOUT_EDIT = JSON.stringify({
    "approval-floor": { margin_seconds: 300, lease_seconds: { publish: 60 } },
  });
  const SHORT = (kind: string) =>
    JSON.stringify({
      "approval-floor": {
        margin_seconds: 300,
        lease_seconds: { publish: 60, edit: 60, delete: 60 },
        [`${kind}_window_seconds`]: 60,
      },
    });
  it.each([
    { kind: "edit", facts: WITHOUT_EDIT, code: "SH422", reason: "capability_missing" },
    { kind: "edit", facts: SHORT("edit"), code: "SH409", reason: "edit_window_closed" },
    { kind: "delete", facts: SHORT("delete"), code: "SH409", reason: "delete_window_closed" },
  ])(
    "$kind with $reason leaves the request open and writes nothing",
    async ({ kind, facts, code, reason }) => {
      const p = await publishedPost(true);
      const asked = (kind === "edit" ? await edit(p, "late text") : await remove(p)).rows[0];
      const request = asked?.approval_request_id as string;
      const refused = await approve(p, request, facts);
      expect([refused.error?.code, refused.error?.message]).toEqual([code, `post: ${reason}`]);
      expect((await requestOf(request))?.state).toBe("open");
      expect([await operationsOf(p, kind), await grantsOf(p), (await variantOf(p))?.text]).toEqual([
        [],
        [],
        "",
      ]);
    },
  );
});
