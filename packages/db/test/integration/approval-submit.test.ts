import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

// Scheduling is the submit: the definer answers the targets, whether they were scheduled or wait for approval, and the
// request that holds them.
const SCHEDULE = `SELECT * FROM app.post_schedule($1, $2, $3::uuid[], '2099-07-01 10:00', 'UTC',
  '2099-07-01T10:00:00Z', false, $4, NULL)`;

interface Home {
  ws: string;
  post: string;
  version: string;
  variants: string[];
}
async function home(o: { covered?: boolean; channels?: number; approvers?: string[] } = {}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    if (o.covered !== false) {
      await plantPolicy(client, ws, {
        steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: o.approvers ?? [U.approver] }],
      });
    }
    const channels = [];
    for (let at = 0; at < (o.channels ?? 1); at++) channels.push(await plantChannel(client, ws));
    const planted = await plantPost(client, ws, { state: "draft", channels });
    return { ws, post: planted.post, version: planted.version, variants: planted.variants };
  });
}
const schedule = (h: Home, variants: string[] | null = null, version = h.version) =>
  t.exec(seat(U.editor, h.ws), SCHEDULE, [h.ws, h.post, variants, version]);
const requestsOf = (post: string) =>
  t.rows(
    "SELECT state, closed_reason, cycle, kind, version_id, variant_fingerprints, step_plan, policy_version FROM app.approval_requests WHERE post_id = $1 ORDER BY created_at, id",
    [post],
  );
const stateOf = async (post: string) =>
  (await t.rows("SELECT status FROM app.posts WHERE id = $1", [post]))[0]?.status;
const variantStates = async (post: string) =>
  (await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1 ORDER BY id", [post])).map(
    (row) => row.schedule_state,
  );

describe("scheduling a covered post is a submit", () => {
  it("freezes the plan and the fingerprints, puts the post in review and answers needs_approval", async () => {
    const h = await home();
    const done = await schedule(h);
    expect(done.error).toBeUndefined();
    expect(done.rows[0]).toMatchObject({ variant_ids: h.variants, outcome: "needs_approval" });
    const [request] = await requestsOf(h.post);
    expect(request).toMatchObject({ state: "open", cycle: 0, kind: "publish", version_id: h.version });
    expect(request?.step_plan).toEqual([
      { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] },
    ]);
    const prints = await t.rows("SELECT app.approval_fingerprint_for($1, $2, 'publish', NULL) AS fp", [
      h.ws,
      h.variants[0],
    ]);
    expect(request?.variant_fingerprints).toEqual({ [h.variants[0] as string]: prints[0]?.fp });
    expect(done.rows[0]?.request_id).toBe(
      (await t.rows("SELECT id FROM app.approval_requests WHERE post_id = $1", [h.post]))[0]?.id,
    );
    expect([await stateOf(h.post), await variantStates(h.post)]).toEqual(["in_review", ["needs_approval"]]);
  });

  it("schedules as before when no policy covers the post, and opens no request", async () => {
    const h = await home({ covered: false });
    const done = await schedule(h);
    expect(done.rows[0]).toMatchObject({ outcome: "scheduled", request_id: null });
    expect([await requestsOf(h.post), await stateOf(h.post), await variantStates(h.post)]).toEqual([
      [],
      "scheduled",
      ["scheduled"],
    ]);
  });

  it("refuses a post with no due time and writes nothing", async () => {
    const h = await home();
    const done = await t.exec(
      seat(U.editor, h.ws),
      "SELECT * FROM app.post_schedule($1, $2, NULL, NULL, NULL, NULL, false, $3, NULL)",
      [h.ws, h.post, h.version],
    );
    expect(done.error?.code).toBe("22023");
    expect([await requestsOf(h.post), await variantStates(h.post)]).toEqual([[], ["draft"]]);
  });

  it("refuses with no_eligible_approver when nobody but the author can decide, and writes nothing", async () => {
    const h = await home({ approvers: [U.editor] });
    const done = await schedule(h);
    expect([done.error?.code, done.error?.message]).toEqual([
      "SH409",
      expect.stringContaining("no_eligible_approver"),
    ]);
    expect([await requestsOf(h.post), await variantStates(h.post)]).toEqual([[], ["draft"]]);
  });
});

describe("a submit leaves the open requests of other kinds alone", () => {
  it.each(["edit", "delete"])("scheduling a post keeps its open %s request open", async (kind) => {
    const h = await home();
    const waiting = await t.admin(async (client) => {
      const policy = (
        await client.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1", [h.ws])
      ).rows[0].id as string;
      const plan = [{ step_no: 1, kind: "members" as const, min_approvals: 1, approvers: [U.approver] }];
      return plantRequest(client, h.ws, {
        planted: { post: h.post, version: h.version, variants: h.variants, channels: [] },
        policy,
        plan,
        kind,
      });
    });
    expect((await schedule(h)).rows[0]).toMatchObject({ outcome: "needs_approval" });
    const states = await t.rows(
      "SELECT id, kind, state, closed_reason FROM app.approval_requests WHERE post_id = $1 ORDER BY kind",
      [h.post],
    );
    expect(states.map((row) => [row.kind, row.state, row.closed_reason, row.id === waiting])).toEqual(
      [
        [kind, "open", null, true],
        ["publish", "open", null, false],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  });
});

describe("a later submit replaces the open request", () => {
  it("scheduling a second variant withdraws the request and opens one over the waiting variants and the new one", async () => {
    const h = await home({ channels: 2 });
    const [first, second] = h.variants as [string, string];
    await schedule(h, [first]);
    const done = await schedule(h, [second]);
    expect(done.rows[0]).toMatchObject({ variant_ids: [second], outcome: "needs_approval" });
    const requests = await requestsOf(h.post);
    expect(requests.map((r) => [r.state, r.closed_reason])).toEqual([
      ["withdrawn", "superseded_by_new_version"],
      ["open", null],
    ]);
    expect(Object.keys(requests[1]?.variant_fingerprints as object).sort()).toEqual([first, second].sort());
  });

  it("a new version withdraws the previous request and opens its own at cycle 0", async () => {
    const h = await home();
    await schedule(h);
    const newer = await t.admin(async (client) => {
      const version = await plantVersion(client, h.ws, h.post, 2, U.editor);
      await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [h.post, version]);
      return version;
    });
    const done = await schedule(h, null, newer);
    expect(done.error).toBeUndefined();
    const requests = await requestsOf(h.post);
    expect(requests.map((r) => [r.state, r.closed_reason, r.cycle, r.version_id])).toEqual([
      ["withdrawn", "superseded_by_new_version", 0, h.version],
      ["open", null, 0, newer],
    ]);
  });
});
