import { TEXTS } from "@shoutory/core/reasons/en";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { argsFor, call, idemKey, keyFor, type McpWorld, startMcpWorld } from "../support/mcp-world.js";
import { bearer, idem, postsPath, type User, variantOf } from "../support/public-posts-world.js";
import { addWorkspaceMember, seedChannel, signedUser } from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";

// Sending one post for approval over the public surfaces: the five ways a post is given a time, the cancel route and
// what the post detail tells the composer.
let w: McpWorld;
let key: string;
let keyId: string;
let queue: string;
let approver: User;
let editorTwo: User;

beforeAll(async () => {
  w = await startMcpWorld();
  approver = await signedUser(w.fx, "ask-approver");
  editorTwo = await signedUser(w.fx, "ask-editor-two");
  await addWorkspaceMember(w.fx, w.ws, approver.id, "approver");
  await addWorkspaceMember(w.fx, w.ws, editorTwo.id, "editor");
  // Distinct names, so that the list of reviewers can tell who is in it.
  await w.fx.admin((c) =>
    c.query(`UPDATE auth."user" SET name = 'ask-' || id::text WHERE id = ANY ($1::uuid[])`, [
      [approver.id, w.admin.id],
    ]),
  );
  ({ key, id: keyId } = await keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"]));
  const later = new Date(Date.now() + 2 * 3600_000).toISOString().slice(11, 16);
  queue = (
    await w.fx.admin((c) =>
      c.query(
        `WITH made AS (INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'ask-queue', 'UTC') RETURNING id),
         linked AS (INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) SELECT $1, id, $2 FROM made),
         slots AS (INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
           SELECT $1, id, d, $3::time FROM made, generate_series(1, 7) AS d)
         SELECT id FROM made`,
        [w.ws, w.channel, later],
      ),
    )
  ).rows[0].id as string;
  await w.fx.admin(async (c) => {
    const policy = (
      await c.query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [w.ws])
    ).rows[0].id as string;
    const step = (
      await c.query(
        `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
         VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
        [w.ws, policy],
      )
    ).rows[0].id as string;
    await c.query(
      `INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id)
       SELECT $1, $2, unnest($3::uuid[])`,
      [w.ws, step, [approver.id, w.admin.id]],
    );
  });
}, 120_000);
afterAll(() => w.fx.close());

const REUSED = TEXTS.idempotency_key_reused.message;
const sql = async (text: string, params: unknown[] = []) =>
  (await w.fx.admin((c) => c.query(text, params))).rows;
const setPolicy = (active: boolean) =>
  sql("UPDATE app.approval_policies SET active = $2 WHERE workspace_id = $1", [w.ws, active]);
beforeEach(async () => {
  await setPolicy(true);
  await sql("UPDATE app.workspace_members SET needs_approval = false WHERE workspace_id = $1", [w.ws]);
});

const web = async (who: User, method: string, path: string, body?: unknown) =>
  w.fx.request(path, {
    method,
    headers: {
      cookie: who.cookie,
      ...(method === "GET" ? {} : idem()),
      ...(await versionRead(w.fx, path)),
    },
    ...(body === undefined ? {} : { body }),
  });
type Json = Record<string, unknown>;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Json }).data;
const reasonOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { details?: { reason?: string } } }).error?.details?.reason;

async function draft(): Promise<string> {
  const made = await web(w.editor, "POST", postsPath(w.ws), { draft: { variants: [variantOf(w.channel)] } });
  return (await dataOf(made)).id as string;
}
async function keyDraft(): Promise<string> {
  // A text of its own: the same text again would be answered with the first post.
  const own = idemKey("draft");
  const made = await call(w, key, "create_draft", {
    ...argsFor("create_draft", w.ws, w.channel),
    idempotency_key: own,
    text: `an ask of ${own}`,
  });
  return String(made.data?.post_id);
}
const standing = async (post: string) => ({
  variants: (await sql("SELECT schedule_state FROM app.post_variants WHERE post_id = $1", [post])).map(
    (row) => row.schedule_state,
  ),
  requests: (
    await sql("SELECT kind FROM app.approval_requests WHERE post_id = $1 AND state = 'open'", [post])
  ).map((row) => row.kind),
  operations: (
    await sql(
      `SELECT 1 FROM app.operations o JOIN app.post_variants v ON v.id = o.variant_id WHERE v.post_id = $1`,
      [post],
    )
  ).length,
});

const LATER = { local_due: "2099-01-05T09:00", due_tz: "UTC" };
const slotArgs = (post: string, extra: Json = {}) => ({
  workspace_id: w.ws,
  idempotency_key: idemKey("slot"),
  post_id: post,
  slot: "next_free",
  ...extra,
});
const timeArgs = (post: string, extra: Json = {}) => ({
  workspace_id: w.ws,
  idempotency_key: idemKey("at"),
  post_id: post,
  at: "2099-01-05T09:00:00",
  timezone: "UTC",
  ...extra,
});

interface Entry {
  title: string;
  post: () => Promise<string>;
  // Answers the reason the ask was refused for, or undefined when it was accepted.
  ask: (post: string) => Promise<string | undefined>;
  // Who the ask is recorded as.
  by: () => string;
}
const editor = () => w.editor.id;
const agent = () => keyId;
const ASK = { require_approval: true };
const byWeb = (path: string, body: () => Json) => async (post: string) => {
  const answer = await web(w.editor, "POST", postsPath(w.ws, `/${post}/${path}`), { ...body(), ...ASK });
  return answer.status === 200 ? undefined : ((await reasonOf(answer)) ?? `status ${answer.status}`);
};
const byMcp = (args: (post: string, extra: Json) => Json) => async (post: string) => {
  const answer = await call(w, key, "schedule_post", args(post, ASK));
  return answer.isError ? JSON.stringify(answer.error) : undefined;
};
const ENTRIES: Entry[] = [
  { title: "POST schedule", post: draft, ask: byWeb("schedule", () => LATER), by: editor },
  { title: "POST publish", post: draft, ask: byWeb("publish", () => ({})), by: editor },
  { title: "POST queue", post: draft, ask: byWeb("queue", () => ({ queue_id: queue })), by: editor },
  { title: "MCP schedule_post at", post: keyDraft, ask: byMcp(timeArgs), by: agent },
  { title: "MCP schedule_post next_free", post: keyDraft, ask: byMcp(slotArgs), by: agent },
];

describe("asking for approval on each way a post is given a time", () => {
  it.each(ENTRIES)("$title with require_approval opens one request and sends nothing", async (row) => {
    const post = await row.post();
    expect(await row.ask(post)).toBeUndefined();
    expect(await standing(post)).toEqual({
      variants: ["needs_approval"],
      requests: ["publish"],
      operations: 0,
    });
    expect(await askerOf(post)).toBe(row.by());
  });

  it.each(ENTRIES)("$title with no active policy is refused and changes nothing", async (row) => {
    const post = await row.post();
    await setPolicy(false);
    expect(await row.ask(post)).toContain("no_approval_policy");
    expect(await standing(post)).toEqual({ variants: ["draft"], requests: [], operations: 0 });
    const claims = await sql("SELECT 1 FROM app.queue_slot_claims WHERE post_id = $1", [post]);
    expect([await askerOf(post), claims]).toEqual([null, []]);
  });

  // The second call asks for the slot the post already holds, which the definer answers without scheduling again.
  it.each([
    { title: "asked", extra: ASK, outcome: "needs_approval" },
    { title: "not asked", extra: {}, outcome: "scheduled" },
  ])("POST queue $title answers $outcome, and again for the slot it holds", async ({ extra, outcome }) => {
    const post = await draft();
    const add = async (body: Json) =>
      dataOf(await web(w.editor, "POST", postsPath(w.ws, `/${post}/queue`), { queue_id: queue, ...body }));
    const first = await add(extra);
    const again = await add({ slot_at: first.slot_at });
    expect([first.outcome, again.outcome]).toEqual([outcome, outcome]);
  });

  it("refuses a require_approval that is not a boolean and changes nothing", async () => {
    const post = await draft();
    const answer = await web(w.editor, "POST", postsPath(w.ws, `/${post}/schedule`), {
      ...LATER,
      require_approval: "yes",
    });
    expect(answer.status).toBe(400);
    expect(await standing(post)).toEqual({ variants: ["draft"], requests: [], operations: 0 });
  });

  it.each([
    { title: "at", args: timeArgs, code: "unprocessable", said: "idempotency_key_reused" },
    { title: "next_free", args: slotArgs, code: "validation_failed", said: REUSED },
  ])("refuses the same MCP key with the field added and does nothing ($title)", async (row) => {
    const post = await keyDraft();
    const first = row.args(post, {});
    expect((await call(w, key, "schedule_post", first)).data?.outcome).toBe("scheduled");
    const second = await call(w, key, "schedule_post", { ...first, ...ASK });
    expect([second.isError, second.error]).toEqual([
      true,
      expect.objectContaining({ code: row.code, message: expect.stringContaining(row.said) }),
    ]);
    expect(await standing(post)).toEqual({ variants: ["scheduled"], requests: [], operations: 0 });
    expect(await askerOf(post)).toBeNull();
  });
});

// An asked post waiting on its request, planted so that the cancel route does not depend on the ways of asking.
async function askedPost(by: User = w.editor): Promise<string> {
  const post = await draft();
  await web(by, "POST", postsPath(w.ws, `/${post}/schedule`), LATER);
  await sql("UPDATE app.posts SET approval_asked_by = $2 WHERE id = $1", [post, by.id]);
  await sql("UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE post_id = $1", [post]);
  return post;
}
const cancelPath = (workspace: string, post: string) =>
  `${postsPath(workspace, `/${post}`)}/approval-ask/cancel`;
const askerOf = async (post: string) =>
  (await sql("SELECT approval_asked_by AS by FROM app.posts WHERE id = $1", [post]))[0]?.by;

describe("the cancel route", () => {
  it.each([
    { who: "the asker", as: () => w.editor, status: 200 },
    { who: "an Admin", as: () => w.admin, status: 200 },
    { who: "another Editor", as: () => editorTwo, status: 403 },
    { who: "a Viewer", as: () => w.viewer, status: 403 },
    { who: "a member of another organization", as: () => w.foreign, status: 404 },
  ])("$who answers $status", async ({ as, status }) => {
    const post = await askedPost();
    const answer = await web(as(), "POST", cancelPath(w.ws, post), {});
    expect(answer.status).toBe(status);
    expect(await askerOf(post)).toBe(status === 200 ? null : w.editor.id);
  });

  it("refuses an API key, whatever its scopes", async () => {
    const post = await askedPost();
    const answer = await w.fx.request(cancelPath(w.ws, post), {
      method: "POST",
      keyless: true,
      headers: { ...bearer(key), ...idem() },
      body: {},
    });
    expect([401, 403]).toContain(answer.status);
    expect(await askerOf(post)).toBe(w.editor.id);
  });

  it("answers 404 for a post of another workspace named under this one", async () => {
    const post = await askedPost();
    const answer = await web(w.owner, "POST", cancelPath(w.wsB, post), {});
    expect([answer.status, await askerOf(post)]).toEqual([404, w.editor.id]);
  });

  it("writes one audit row that names the post", async () => {
    const post = await askedPost();
    expect((await web(w.editor, "POST", cancelPath(w.ws, post), {})).status).toBe(200);
    const audit = await sql(
      "SELECT resource_id FROM app.audit_logs WHERE action = 'approval.ask_cancelled' AND resource_id = $1",
      [post],
    );
    expect(audit).toEqual([{ resource_id: post }]);
  });

  it("gives a duplicate of an asked post no ask", async () => {
    const post = await askedPost();
    const made = await web(w.editor, "POST", postsPath(w.ws, `/${post}/duplicate`), {});
    expect(made.status).toBe(201);
    expect(await askerOf((await dataOf(made)).id as string)).toBeNull();
  });
});

const detailOf = async (who: User, post: string) => {
  const answer = await web(who, "GET", postsPath(w.ws, `/${post}`));
  const data = await dataOf(answer);
  return {
    approval_asked: data.approval_asked,
    can_ask_approval: data.can_ask_approval,
    can_cancel_ask: data.can_cancel_ask,
    approval_covers: data.approval_covers,
    reviewers: data.approval_reviewers !== undefined,
  };
};
const names = async (...users: User[]) =>
  (await sql('SELECT name FROM auth."user" WHERE id = ANY ($1::uuid[])', [users.map((user) => user.id)])).map(
    (row) => row.name as string,
  );

describe("what the post detail tells the composer", () => {
  it.each([
    { title: "a direct author, with a policy", policy: true, marked: false, can: true },
    { title: "a direct author, with no policy", policy: false, marked: false, can: false },
    { title: "a marked author", policy: true, marked: true, can: false },
  ])("$title: can ask is $can", async ({ policy, marked, can }) => {
    const post = await draft();
    await setPolicy(policy);
    if (marked)
      await sql(
        "UPDATE app.workspace_members SET needs_approval = true WHERE workspace_id = $1 AND user_id = $2",
        [w.ws, w.editor.id],
      );
    const shown = await detailOf(w.editor, post);
    expect([shown.approval_asked, shown.can_ask_approval, shown.can_cancel_ask]).toEqual([false, can, false]);
    // A marked author is covered, so the reviewers are named for the submit button.
    expect(shown.reviewers).toBe(can || marked);
  });

  it.each([
    { who: "the asker", as: () => w.editor, cancel: true },
    { who: "an Admin", as: () => w.admin, cancel: true },
    { who: "another Editor", as: () => editorTwo, cancel: false },
  ])("an asked post shows the ask to $who, who may cancel it: $cancel", async ({ as, cancel }) => {
    const post = await askedPost();
    const shown = await detailOf(as(), post);
    expect([shown.approval_asked, shown.can_cancel_ask, shown.approval_covers]).toEqual([true, cancel, true]);
  });

  it("shows a marked person who did not ask the ask, with nothing to ask or cancel", async () => {
    const post = await askedPost();
    await sql(
      "UPDATE app.workspace_members SET needs_approval = true WHERE workspace_id = $1 AND user_id = $2",
      [w.ws, editorTwo.id],
    );
    const shown = await detailOf(editorTwo, post);
    expect(shown).toMatchObject({
      approval_asked: true,
      can_ask_approval: false,
      can_cancel_ask: false,
      approval_covers: true,
    });
  });

  it("leaves the caller out of the reviewers it names", async () => {
    const post = await draft();
    const [adminName, approverName] = [...(await names(w.admin)), ...(await names(approver))];
    const seen = await dataOf(await web(w.admin, "GET", postsPath(w.ws, `/${post}`)));
    const steps = (seen.approval_reviewers ?? []) as { names: string[] }[];
    const listed = steps.flatMap((step) => step.names);
    expect(listed).toContain(approverName);
    expect(listed).not.toContain(adminName);
  });
});

// The channels of a post, in the order given: the state of each, whether a restore holds it and whether the post's
// open request covers it.
async function targetsOf(post: string, channels: string[]) {
  const found = await sql(
    `SELECT v.channel_id, v.schedule_state AS state, v.restore_held_at IS NOT NULL AS held,
       EXISTS (SELECT 1 FROM app.approval_requests AS r WHERE r.post_id = v.post_id AND r.state = 'open'
         AND r.variant_fingerprints ? v.id::text) AS asked
     FROM app.post_variants AS v WHERE v.post_id = $1`,
    [post],
  );
  return channels.map((channel) => found.find((row) => row.channel_id === channel));
}

describe("asking for approval on a post with channels a restore holds", () => {
  it("asks for the one channel named, leaves the other held, and asks for that one on its own later", async () => {
    const second = await seedChannel(w.fx, w.ws, "connected", "ask-second", "fixture_oauth");
    const channels = [w.channel, second];
    const made = await web(w.editor, "POST", postsPath(w.ws), {
      draft: { variants: channels.map((channel) => variantOf(channel)) },
    });
    const post = (await dataOf(made)).id as string;
    await web(w.editor, "POST", postsPath(w.ws, `/${post}/schedule`), LATER);
    // What a restore leaves on a post that may have gone out.
    await sql("UPDATE app.post_variants SET restore_held_at = now() WHERE post_id = $1", [post]);
    await sql(
      "UPDATE app.workspace_members SET needs_approval = true WHERE workspace_id = $1 AND user_id = $2",
      [w.ws, w.editor.id],
    );
    const ids = await sql("SELECT id, channel_id FROM app.post_variants WHERE post_id = $1", [post]);
    const answerFor = (channel: string) =>
      web(w.editor, "POST", postsPath(w.ws, `/${post}/schedule`), {
        ...LATER,
        ...ASK,
        variant_ids: [ids.find((row) => row.channel_id === channel)?.id],
        confirm_hold_release: true,
      });

    const first = await answerFor(w.channel);
    expect([first.status, await reasonOf(first.clone())]).toEqual([200, undefined]);
    expect(await targetsOf(post, channels)).toMatchObject([
      { state: "needs_approval", held: false, asked: true },
      { state: "scheduled", held: true, asked: false },
    ]);

    // The first was approved and has gone out.
    await sql("UPDATE app.approval_requests SET state = 'approved' WHERE post_id = $1", [post]);
    await sql(
      "UPDATE app.post_variants SET schedule_state = 'settled', published_at = now() WHERE post_id = $1 AND channel_id = $2",
      [post, w.channel],
    );
    expect((await answerFor(second)).status).toBe(200);
    expect(await targetsOf(post, channels)).toMatchObject([
      { state: "settled", held: false, asked: false },
      { state: "needs_approval", held: false, asked: true },
    ]);
  });
});
