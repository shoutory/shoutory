import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  markAsked,
  markNeedsApproval,
  plantChannel,
  plantGrant,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
  seat,
  uncoverWorkspace,
} from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";
import { publishTarget } from "../support/published-seed.js";

const t = approvalDb();

// A published post of an editor under a policy; `deletes` says whether the policy asks approval for deletes.
async function publishedPost(deletes: boolean, parts = 1, marked = true) {
  return t.admin(async (client: Client) => {
    const ws = await freshWorkspace(client);
    await plantPolicy(client, ws, { deletes });
    if (marked) await markNeedsApproval(client, ws, U.editor);
    const planted = await plantPost(client, ws, { state: "scheduled" });
    const made = {
      ws,
      post: planted.post,
      version: planted.version,
      variant: planted.variants[0] as string,
      channel: planted.channels[0] as string,
    };
    await publishTarget(client, { ...made, parts });
    return made;
  });
}
type Published = Awaited<ReturnType<typeof publishedPost>>;

const EDIT = "SELECT * FROM app.post_edit($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8)";
const DELETE = "SELECT * FROM app.post_delete($1, $2, $3, NULL::uuid[], $4::jsonb, $5, $6)";
const element = (channel_id: string, text: string) => ({ channel_id, post_type: "text", text });
// Every target of the post has to be named; the others stay as they are.
const editArgs = (p: Published, text: string, facts: string, others: string[] = []) => [
  p.ws,
  p.post,
  p.version,
  JSON.stringify({
    draft: { variants: [element(p.channel, text), ...others.map((channel) => element(channel, ""))] },
  }),
  randomBytes(32),
  facts,
  requestId(),
  IP,
];
const deleteArgs = (p: Published, facts: string) => [p.ws, p.post, p.version, facts, requestId(), IP];
const edit = (p: Published, text: string, facts = FACTS) =>
  t.exec(seat(U.editor, p.ws), EDIT, editArgs(p, text, facts));
const remove = (p: Published, facts = FACTS) => t.exec(seat(U.editor, p.ws), DELETE, deleteArgs(p, facts));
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

type Asker = "unmarked" | "marked" | "agent of marked" | "supervised agent";
interface Change {
  act: "edit" | "delete";
  asker: Asker;
  post: "own" | "an unmarked person's" | "a version a marked person published" | "a supervised agent's";
  policy: "on" | "deletes off" | "off";
  budget?: true;
  waits: boolean;
}
const OTHERS = "an unmarked person's" as const;
const CHANGES: Change[] = [
  { act: "edit", asker: "unmarked", post: "own", policy: "on", waits: false },
  { act: "delete", asker: "unmarked", post: OTHERS, policy: "on", waits: false },
  {
    act: "edit",
    asker: "unmarked",
    post: "a version a marked person published",
    policy: "on",
    waits: false,
  },
  { act: "edit", asker: "marked", post: OTHERS, policy: "on", waits: true },
  { act: "delete", asker: "marked", post: "own", policy: "on", waits: true },
  { act: "delete", asker: "marked", post: OTHERS, policy: "deletes off", waits: false },
  { act: "edit", asker: "marked", post: "own", policy: "off", waits: false },
  { act: "delete", asker: "agent of marked", post: OTHERS, policy: "on", waits: true },
  { act: "delete", asker: "agent of marked", post: "own", policy: "on", waits: true },
  { act: "delete", asker: "supervised agent", post: OTHERS, policy: "deletes off", waits: true },
  { act: "delete", asker: "supervised agent", post: "own", policy: "off", waits: true },
  { act: "edit", asker: "unmarked", post: "a supervised agent's", policy: "off", waits: true },
  { act: "edit", asker: "unmarked", post: "own", policy: "off", budget: true, waits: false },
];

async function askerFor(client: Client, ws: string, asker: Asker) {
  if (asker === "unmarked" || asker === "marked") return { id: U.editor, key: undefined };
  const supervised = asker === "supervised agent";
  const { key } = await plantAgent(client, {
    ws,
    createdBy: supervised ? U.admin : U.editor,
    scopes: ["posts:create", "posts:schedule", "posts:delete"],
    policy: { mode: supervised ? "supervised" : "bounded" },
  });
  return { id: key, key };
}

async function approvedBudget(
  client: Client,
  ws: string,
  post: string,
  made: { policy: string; plan: Step[] },
) {
  const channel = await plantChannel(client, ws);
  const variant = (
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state)
       VALUES ($1, $2, $3, 'draft') RETURNING id`,
      [ws, post, channel],
    )
  ).rows[0].id as string;
  const version = (await client.query("SELECT current_version_id FROM app.posts WHERE id = $1", [post]))
    .rows[0].current_version_id as string;
  const planted = { post, version, variants: [variant], channels: [channel] };
  await plantRequest(client, ws, { planted, ...made, kind: "budget", state: "approved" });
  return channel;
}

// A published post as the row describes it, not yet settled.
async function plantedFor(
  client: Client,
  ws: string,
  row: Change,
  asker: { id: string; key: string | undefined },
) {
  const author = row.post === "own" ? asker.id : U.admin;
  const published = row.post === "a version a marked person published";
  const planted = await plantPost(client, ws, {
    state: "scheduled",
    author,
    editedBy: published ? U.approver : author,
  });
  if (published) await markNeedsApproval(client, ws, U.approver);
  if (row.post === "own" && asker.key) await makeAgentPost(client, planted.post, asker.key);
  if (row.post === "a supervised agent's") {
    const { key } = await plantAgent(client, { ws, createdBy: U.admin, policy: { mode: "supervised" } });
    await makeAgentPost(client, planted.post, key);
  }
  return planted;
}

async function changed(row: Change) {
  return t.admin(async (client: Client) => {
    const ws = await freshWorkspace(client);
    const made = await plantPolicy(client, ws, { deletes: row.policy !== "deletes off" });
    if (row.policy === "off") await uncoverWorkspace(client, ws);
    const asker = await askerFor(client, ws, row.asker);
    const planted = await plantedFor(client, ws, row, asker);
    const target = {
      ws,
      post: planted.post,
      version: planted.version,
      variant: planted.variants[0] as string,
      channel: planted.channels[0] as string,
    };
    await publishTarget(client, { ...target, parts: 1 });
    const others = row.budget ? [await approvedBudget(client, ws, planted.post, made)] : [];
    if (row.asker === "marked" || row.asker === "agent of marked")
      await markNeedsApproval(client, ws, U.editor);
    return { target, others, key: asker.key };
  });
}

describe("a change to a published post waits by who asks and who wrote it, and every wait has a request", () => {
  it.each(CHANGES)("$act by $asker of $post post, policy $policy: waits is $waits", async (row) => {
    const { target, others, key } = await changed(row);
    const ctx = key ? keySeat(key, target.ws) : seat(U.editor, target.ws);
    const answer =
      row.act === "edit"
        ? await t.exec(ctx, EDIT, editArgs(target, "a changed text", FACTS, others))
        : await t.exec(ctx, DELETE, deleteArgs(target, FACTS));
    expect(answer.error).toBeUndefined();
    const open = await t.rows(
      "SELECT kind FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
      [target.post],
    );
    expect([answer.rows[0]?.outcome, open, (await operationsOf(target, row.act)).length]).toEqual(
      row.waits ? ["needs_approval", [{ kind: row.act }], 0] : ["ok", [], 1],
    );
  });
});

describe("an approval already given is carried out", () => {
  it.each(["edit", "delete"] as const)(
    "a marked person's %s request is approved after they are switched off",
    async (act) => {
      const p = await publishedPost(true);
      await t.admin((client) => markNeedsApproval(client, p.ws, U.editor));
      const asked = (act === "edit" ? await edit(p, "a later text") : await remove(p)).rows[0];
      await t.rows("UPDATE app.workspace_members SET needs_approval = false WHERE workspace_id = $1", [p.ws]);
      expect((await approve(p, asked?.approval_request_id as string)).error).toBeUndefined();
      expect(await operationsOf(p, act)).toHaveLength(1);
    },
  );

  it("a delete of a thread of three parts is admitted with its grant once approved", async () => {
    const p = await publishedPost(true, 3);
    await t.admin((client) => markNeedsApproval(client, p.ws, U.editor));
    const asked = (await remove(p)).rows[0];
    expect(asked?.outcome).toBe("needs_approval");
    expect((await approve(p, asked?.approval_request_id as string)).error).toBeUndefined();
    const [operation] = await operationsOf(p, "delete");
    const [grant] = await grantsOf(p);
    expect(operation?.approval_grant_id).toBe(grant?.id);
  });
});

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

describe("a published post that was sent for approval", () => {
  it("opens one request for an edit, and after the cancel an edit applies directly", async () => {
    const p = await publishedPost(true, 1, false);
    await t.admin((client) => markAsked(client, p.post, U.editor));
    const first = await edit(p, "the first edit");
    const open = () =>
      t.rows("SELECT kind FROM app.approval_requests WHERE post_id = $1 AND state = 'open'", [p.post]);
    expect([first.rows[0]?.outcome, (await open()).map((row) => row.kind)]).toEqual([
      "needs_approval",
      ["edit"],
    ]);

    const cancelled = await t.exec(seat(U.editor, p.ws), "SELECT app.post_approval_cancel($1, $2, $3, $4)", [
      p.ws,
      p.post,
      requestId(),
      IP,
    ]);
    expect(cancelled.error).toBeUndefined();
    const second = await edit(p, "the second edit");
    expect(second.error).toBeUndefined();
    expect(second.rows[0]?.outcome).not.toBe("needs_approval");
    expect([await open(), (await variantOf(p))?.text]).toEqual([[], "the second edit"]);
  });

  it.each([
    { deletes: true, open: ["delete"], operations: 0 },
    { deletes: false, open: [], operations: 1 },
  ])("is deleted with deletes needing approval $deletes: requests $open", async (row) => {
    const p = await publishedPost(row.deletes, 1, false);
    await t.admin((client) => markAsked(client, p.post, U.editor));
    expect((await remove(p)).error).toBeUndefined();
    const open = await t.rows(
      "SELECT kind FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
      [p.post],
    );
    expect([open.map((one) => one.kind), (await operationsOf(p, "delete")).length]).toEqual([
      row.open,
      row.operations,
    ]);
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

const MARK = { level: "full", generation_ids: ["0190a000-0000-7000-8000-000000000001"] };
const markedElement = (channel: string, text = "") => ({ ...element(channel, text), ai_assisted: MARK });
const columnOf = async (variant: string) =>
  (
    await t.rows("SELECT to_jsonb(v) -> 'ai_assisted' AS mark FROM app.post_variants AS v WHERE id = $1", [
      variant,
    ])
  )[0]?.mark;

describe("a published post edited in nothing but its mark", () => {
  it.each(["without approval", "with approval"])(
    "writes the mark, sends nothing and leaves no grant, %s",
    async (how) => {
      const p = await publishedPost(false, 1, how === "with approval");
      const args = editArgs(p, "", FACTS);
      args[3] = JSON.stringify({ draft: { variants: [markedElement(p.channel)] } });
      const asked = await t.exec(seat(U.editor, p.ws), EDIT, args);
      expect(asked.error?.message).toBeUndefined();
      const request = asked.rows[0]?.approval_request_id as string | null;
      if (request) expect((await approve(p, request)).error?.message).toBeUndefined();
      const sent = await t.rows("SELECT app.variant_sent_body($1, $2) AS body", [p.ws, p.variant]);
      expect([await operationsOf(p, "edit"), await grantsOf(p), sent[0]?.body]).toEqual([[], [], null]);
      expect(await columnOf(p.variant)).toEqual(MARK);
    },
  );
});

describe("a change of the mark alone behaves as a change of text does", () => {
  // The variants a new version leaves behind the text that was scheduled or asked about.
  async function pendingAfter(state: "scheduled" | "needs_approval", change: "text" | "mark") {
    const made = await t.admin(async (client: Client) => {
      const ws = await freshWorkspace(client);
      const planted = await plantPost(client, ws, { state });
      return {
        ws,
        post: planted.post,
        version: planted.version,
        channel: planted.channels[0] as string,
      };
    });
    await t.rows("UPDATE app.post_versions SET snapshot = $2::jsonb WHERE id = $1", [
      made.version,
      JSON.stringify({ draft: { variants: [element(made.channel, "")] } }),
    ]);
    const next = change === "text" ? element(made.channel, "new words") : markedElement(made.channel);
    const saved = await t.exec(
      seat(U.editor, made.ws),
      "SELECT * FROM app.post_autosave($1, $2, $3, $4::jsonb, $5)",
      [made.ws, made.post, made.version, JSON.stringify({ draft: { variants: [next] } }), randomBytes(32)],
    );
    expect(saved.error?.message).toBeUndefined();
    return (saved.rows[0]?.pending_changes as string[] | undefined)?.length;
  }

  it.each(["scheduled", "needs_approval"] as const)("on a %s post", async (state) => {
    expect([await pendingAfter(state, "text"), await pendingAfter(state, "mark")]).toEqual([1, 1]);
  });
});

describe("a grant no longer covers a post whose mark alone changed after it was approved", () => {
  // A held post of a marked person with a real grant: release sends the approved version only while nothing changed.
  async function releaseAfter(change: "nothing" | "text" | "mark") {
    const made = await t.admin(async (client: Client) => {
      const ws = await freshWorkspace(client);
      const { policy, plan } = await plantPolicy(client, ws, {});
      await markNeedsApproval(client, ws, U.editor);
      const planted = await plantPost(client, ws, { state: "scheduled" });
      await client.query("UPDATE app.post_versions SET snapshot = $2::jsonb WHERE id = $1", [
        planted.version,
        JSON.stringify({ draft: { variants: [element(planted.channels[0] as string, "")] } }),
      ]);
      const request = await plantRequest(client, ws, { planted, policy, plan, state: "approved" });
      const variant = planted.variants[0] as string;
      await plantGrant(client, ws, { request, variant });
      await client.query("UPDATE app.post_variants SET held_at = now() WHERE id = $1", [variant]);
      return { ws, post: planted.post, version: planted.version, channel: planted.channels[0] as string };
    });
    if (change !== "nothing") {
      const next = change === "text" ? element(made.channel, "new words") : markedElement(made.channel);
      const saved = await t.exec(
        seat(U.editor, made.ws),
        "SELECT * FROM app.post_autosave($1, $2, $3, $4::jsonb, $5)",
        [made.ws, made.post, made.version, JSON.stringify({ draft: { variants: [next] } }), randomBytes(32)],
      );
      expect(saved.error?.message).toBeUndefined();
    }
    const released = await t.exec(seat(U.editor, made.ws), "SELECT app.post_release($1, $2)", [
      made.ws,
      made.post,
    ]);
    return released.error?.message ?? "released";
  }

  it("refuses the release after a change of the mark as after a change of text", async () => {
    expect([await releaseAfter("nothing"), await releaseAfter("text"), await releaseAfter("mark")]).toEqual([
      "released",
      "post: held_has_changes",
      "post: held_has_changes",
    ]);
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
