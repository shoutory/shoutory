import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantGrant,
  plantOperation,
  plantPolicy,
  plantPost,
  plantRequest,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

const RESCHEDULE = "SELECT * FROM app.post_reschedule($1, $2, $3::jsonb)";
const UNSCHEDULE = "SELECT app.post_unschedule($1, $2, $3::uuid[]) AS ids";

interface Home {
  ws: string;
  post: string;
  variants: string[];
  request: string | undefined;
}
// A scheduled post with one live publish grant per target when the workspace has a policy, none otherwise.
async function home(o: {
  covered: boolean;
  targets?: number;
  state?: "scheduled" | "needs_approval";
  unmarked?: true;
}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channels = [];
    for (let at = 0; at < (o.targets ?? 1); at++) channels.push(await plantChannel(client, ws));
    const planted = await plantPost(client, ws, { channels, state: o.state ?? "scheduled" });
    if (!o.covered) return { ws, post: planted.post, variants: planted.variants, request: undefined };
    const { policy, plan } = await plantPolicy(client, ws);
    if (!o.unmarked) await markNeedsApproval(client, ws, U.editor);
    const request = await plantRequest(client, ws, {
      planted,
      policy,
      plan,
      state: o.state === "needs_approval" ? "open" : "approved",
    });
    if (o.state !== "needs_approval") {
      for (const variant of planted.variants) await plantGrant(client, ws, { request, variant });
    }
    return { ws, post: planted.post, variants: planted.variants, request };
  });
}
const move = (h: Home, variant: string, confirm?: boolean) =>
  t.exec(seat(U.editor, h.ws), RESCHEDULE, [
    h.ws,
    variant,
    JSON.stringify({
      variant_id: variant,
      local_due: "2099-07-01T10:00",
      due_tz: "UTC",
      due_at: "2099-07-01T10:00:00Z",
      due_disambiguation: "earlier",
      ...(confirm === undefined ? {} : { confirm_approval_reset: confirm }),
    }),
  ]);
const grantsOf = (h: Home) =>
  t.rows("SELECT revoke_reason FROM app.approval_grants WHERE workspace_id = $1 ORDER BY id", [h.ws]);
const requestsOf = (h: Home) =>
  t.rows(
    "SELECT state, closed_reason, variant_fingerprints FROM app.approval_requests WHERE post_id = $1 ORDER BY created_at, id",
    [h.post],
  );
const stateOf = async (h: Home) => ({
  status: (await t.rows("SELECT status FROM app.posts WHERE id = $1", [h.post]))[0]?.status,
  variants: (
    await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1 ORDER BY id", [h.post])
  ).map((row) => row.schedule_state),
});

describe("moving a covered target", () => {
  it.each([undefined, false])(
    "answers approval_reset_needs_confirm without a true confirm (%s)",
    async (confirm) => {
      const h = await home({ covered: true });
      const answer = await move(h, h.variants[0] as string, confirm);
      expect([answer.error?.code, answer.error?.message]).toEqual([
        "SH409",
        expect.stringContaining("approval_reset_needs_confirm"),
      ]);
      expect(await grantsOf(h)).toEqual([{ revoke_reason: null }]);
      expect(await stateOf(h)).toEqual({ status: "scheduled", variants: ["scheduled"] });
    },
  );

  it("with the confirm revokes the grants, opens a new request and waits for approval", async () => {
    const h = await home({ covered: true });
    const answer = await move(h, h.variants[0] as string, true);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ variant_ids: h.variants, outcome: "needs_approval" });
    expect(await grantsOf(h)).toEqual([{ revoke_reason: "schedule_changed" }]);
    expect((await requestsOf(h)).map((r) => r.state)).toEqual(["approved", "open"]);
    expect(await stateOf(h)).toEqual({ status: "in_review", variants: ["needs_approval"] });
  });

  it("moves a target that waits for approval, replacing its open request", async () => {
    const h = await home({ covered: true, state: "needs_approval" });
    expect((await move(h, h.variants[0] as string, true)).rows[0]).toMatchObject({
      outcome: "needs_approval",
    });
    expect((await requestsOf(h)).map((r) => [r.state, r.closed_reason])).toEqual([
      ["withdrawn", "rescheduled"],
      ["open", null],
    ]);
  });
});

interface Admitted extends Home {
  operation: string;
}
// A covered post that admission already took: an approved request, its live grant, and the operation that waits.
async function admittedHome(state: "pending" | "missed"): Promise<Admitted> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channel = await plantChannel(client, ws);
    const planted = await plantPost(client, ws, { channels: [channel], state: "scheduled" });
    const { policy, plan } = await plantPolicy(client, ws);
    await markNeedsApproval(client, ws, U.editor);
    const request = await plantRequest(client, ws, { planted, policy, plan, state: "approved" });
    const variant = planted.variants[0] as string;
    const grant = await plantGrant(client, ws, { request, variant });
    await client.query("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [
      variant,
    ]);
    const operation = await plantOperation(client, ws, { variant, channel, state, grant });
    return { ws, post: planted.post, variants: planted.variants, request, operation };
  });
}
const RESOLVE = "SELECT * FROM app.resolve_operation($1, $2, 'reschedule', $3::jsonb)";
const LATER = {
  local_due: "2099-07-01T10:00",
  due_tz: "UTC",
  due_at: "2099-07-01T10:00:00Z",
  due_disambiguation: "earlier",
};
const admittedMoves: [
  string,
  "pending" | "missed",
  (h: Admitted, confirm?: boolean) => ReturnType<typeof move>,
][] = [
  ["a calendar move", "pending", (h, confirm) => move(h, h.variants[0] as string, confirm)],
  [
    "a resolution",
    "missed",
    (h, confirm) =>
      t.exec(seat(U.owner, h.ws), RESOLVE, [
        h.ws,
        h.operation,
        JSON.stringify({ ...LATER, ...(confirm === undefined ? {} : { confirm_approval_reset: confirm }) }),
      ]),
  ],
];

describe("moving a covered post that was already admitted", () => {
  it.each(admittedMoves)("%s without the confirm changes nothing", async (_name, state, run) => {
    const h = await admittedHome(state);
    const answer = await run(h);
    expect([answer.error?.code, answer.error?.message]).toEqual([
      "SH409",
      expect.stringContaining("approval_reset_needs_confirm"),
    ]);
    expect(await grantsOf(h)).toEqual([{ revoke_reason: null }]);
    expect(await stateOf(h)).toEqual({ status: "scheduled", variants: ["in_progress"] });
  });

  it.each(admittedMoves)(
    "%s with the confirm revokes the grant and returns the target to approval",
    async (_name, state, run) => {
      const h = await admittedHome(state);
      const answer = await run(h, true);
      expect(answer.error).toBeUndefined();
      expect(await grantsOf(h)).toEqual([{ revoke_reason: "schedule_changed" }]);
      expect((await requestsOf(h)).map((r) => r.state)).toEqual(["approved", "open"]);
      expect(await stateOf(h)).toEqual({ status: "in_review", variants: ["needs_approval"] });
    },
  );
});

describe("publishing a covered post now", () => {
  it("is a submit due now: the target waits for approval and nothing is admitted", async () => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      const planted = await plantPost(client, ws, { state: "draft" });
      return { ws, post: planted.post, version: planted.version, variants: planted.variants };
    });
    const answer = await t.exec(
      seat(U.editor, h.ws),
      "SELECT * FROM app.post_publish_now($1, $2, NULL, $3)",
      [h.ws, h.post, h.version],
    );
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ variant_ids: h.variants, outcome: "needs_approval" });
    const [variant] = await t.rows(
      "SELECT schedule_state, publish_now, due_at <= now() AS due FROM app.post_variants WHERE id = $1",
      [h.variants[0]],
    );
    expect(variant).toEqual({ schedule_state: "needs_approval", publish_now: true, due: true });
    expect(
      (
        await t.rows("SELECT count(*)::int AS n FROM app.operations WHERE variant_id = $1", [h.variants[0]])
      )[0],
    ).toEqual({ n: 0 });
  });
});

describe("moving a covered target while an edit waits for approval", () => {
  it("replaces the publish request and leaves the edit request open", async () => {
    const h = await home({ covered: true, state: "needs_approval" });
    const edit = await t.admin(async (client) => {
      const policy = (
        await client.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1", [h.ws])
      ).rows[0].id as string;
      const version = (await client.query("SELECT current_version_id FROM app.posts WHERE id = $1", [h.post]))
        .rows[0].current_version_id as string;
      const plan = [{ step_no: 1, kind: "members" as const, min_approvals: 1, approvers: [U.approver] }];
      return plantRequest(client, h.ws, {
        planted: { post: h.post, version, variants: h.variants, channels: [] },
        policy,
        plan,
        kind: "edit",
      });
    });
    expect((await move(h, h.variants[0] as string, true)).error).toBeUndefined();
    const states = await t.rows(
      "SELECT kind, state, closed_reason, id FROM app.approval_requests WHERE post_id = $1 ORDER BY created_at, id",
      [h.post],
    );
    expect(states.map((row) => [row.kind, row.state, row.id === edit])).toEqual([
      ["publish", "withdrawn", false],
      ["edit", "open", true],
      ["publish", "open", false],
    ]);
  });
});

describe("moving a target no policy covers", () => {
  it("needs no confirm and answers scheduled with no request", async () => {
    const h = await home({ covered: false });
    const answer = await move(h, h.variants[0] as string);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "scheduled", request_id: null });
    expect(await stateOf(h)).toEqual({ status: "scheduled", variants: ["scheduled"] });
  });
});

// Two targets that wait under one open request. `second` says who saved the version the second target froze; the
// post's author and the first version are the editor's. `marked` is read after the request was opened.
async function twoWaiting(o: { marked: (keyof typeof U)[]; second?: "approver" }): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channels = [await plantChannel(client, ws), await plantChannel(client, ws)];
    const planted = await plantPost(client, ws, { channels });
    if (o.second) {
      const version = await plantVersion(client, ws, planted.post, 2, U[o.second]);
      await client.query("UPDATE app.post_variants SET frozen_version_id = $2 WHERE id = $1", [
        planted.variants[1],
        version,
      ]);
    }
    const { policy, plan } = await plantPolicy(client, ws);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    await markNeedsApproval(client, ws, ...o.marked.map((name) => U[name]));
    return { ws, post: planted.post, variants: planted.variants, request };
  });
}

const SCHEDULE_PART = `SELECT * FROM app.post_schedule($1, $2, $3::uuid[], '2099-07-01 10:00', 'UTC',
  '2099-07-01T10:00:00Z', false, (SELECT current_version_id FROM app.posts WHERE id = $2), NULL)`;
const PART_MOVES = {
  reschedule: (h: Home, variant: string) => move(h, variant, true),
  "schedule of one target": (h: Home, variant: string) =>
    t.exec(seat(U.editor, h.ws), SCHEDULE_PART, [h.ws, h.post, [variant]]),
  unschedule: (h: Home, variant: string) =>
    t.exec(seat(U.editor, h.ws), UNSCHEDULE, [h.ws, h.post, [variant]]),
};
const variantStates = async (h: Home) => {
  const rows = await t.rows("SELECT id, schedule_state FROM app.post_variants WHERE post_id = $1", [h.post]);
  const byId = new Map(rows.map((row) => [row.id as string, row.schedule_state as string]));
  return h.variants.map((variant) => byId.get(variant));
};
const openOver = async (h: Home) =>
  (
    await t.rows(
      "SELECT id, variant_fingerprints FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
      [h.post],
    )
  ).map((row) => ({ same: row.id === h.request, over: Object.keys(row.variant_fingerprints).sort() }));

describe("moving part of a waiting post leaves no target waiting without a request", () => {
  it.each([
    { act: "reschedule", states: ["scheduled", "scheduled"] },
    { act: "schedule of one target", states: ["scheduled", "scheduled"] },
    { act: "unschedule", states: ["draft", "scheduled"] },
  ] as const)("$act after the writer was switched off: nothing waits", async ({ act, states }) => {
    const h = await twoWaiting({ marked: [] });
    expect((await PART_MOVES[act](h, h.variants[0] as string)).error).toBeUndefined();
    expect([await variantStates(h), await openOver(h)]).toEqual([[...states], []]);
  });

  it("moving the target that needs no approval keeps the other target's request open", async () => {
    const h = await twoWaiting({ marked: ["approver"], second: "approver" });
    expect((await PART_MOVES.reschedule(h, h.variants[0] as string)).error).toBeUndefined();
    const [open] = await openOver(h);
    expect([await variantStates(h), open?.over]).toEqual([["scheduled", "needs_approval"], [h.variants[1]]]);
  });

  it("is refused when the targets that need approval froze different versions, and changes nothing", async () => {
    const h = await twoWaiting({ marked: ["editor"], second: "approver" });
    const answer = await PART_MOVES.reschedule(h, h.variants[0] as string);
    expect(answer.error?.message).toBe("approval: request_already_open");
    expect(await openOver(h)).toEqual([{ same: true, over: [...h.variants].sort() }]);
  });
});

// A scheduled post whose grant a new network manifest revoked: held with no request.
describe("scheduling again a post whose approval was revoked", () => {
  it.each([
    { marked: ["editor"] as const, outcome: "needs_approval", open: 1 },
    { marked: [] as const, outcome: "scheduled", open: 0 },
  ])("answers $outcome when $marked is marked", async ({ marked, outcome, open }) => {
    const h = await home({ covered: true, unmarked: true });
    await t.rows(
      "UPDATE app.approval_grants SET revoked_at = now(), revoke_reason = 'manifest_changed' WHERE workspace_id = $1",
      [h.ws],
    );
    await t.admin((client) => markNeedsApproval(client, h.ws, ...marked.map((name) => U[name])));
    const answer = await move(h, h.variants[0] as string, true);
    expect(answer.error).toBeUndefined();
    expect([answer.rows[0]?.outcome, (await openOver(h)).length]).toEqual([outcome, open]);
  });
});

describe("unscheduling a covered post", () => {
  const unschedule = (h: Home, variants: string[]) =>
    t.exec(seat(U.editor, h.ws), UNSCHEDULE, [h.ws, h.post, variants]);

  it("takes a target that waits for approval back to draft and withdraws its request", async () => {
    const h = await home({ covered: true, state: "needs_approval" });
    expect((await unschedule(h, h.variants)).error).toBeUndefined();
    expect((await requestsOf(h)).map((r) => [r.state, r.closed_reason])).toEqual([
      ["withdrawn", "unscheduled"],
    ]);
    expect(await stateOf(h)).toMatchObject({ variants: ["draft"] });
  });

  it("opens a new request for the targets that keep waiting", async () => {
    const h = await home({ covered: true, targets: 2, state: "needs_approval" });
    const [gone, kept] = [...h.variants].sort() as [string, string];
    expect((await unschedule(h, [gone])).error).toBeUndefined();
    const [old, fresh] = await requestsOf(h);
    expect([old?.state, fresh?.state, Object.keys(fresh?.variant_fingerprints as object)]).toEqual([
      "withdrawn",
      "open",
      [kept],
    ]);
    expect(await stateOf(h)).toEqual({ status: "in_review", variants: ["draft", "needs_approval"] });
  });

  it("revokes the live grant of a scheduled target", async () => {
    const h = await home({ covered: true });
    expect((await unschedule(h, h.variants)).error).toBeUndefined();
    expect(await grantsOf(h)).toEqual([{ revoke_reason: "schedule_changed" }]);
  });
});
