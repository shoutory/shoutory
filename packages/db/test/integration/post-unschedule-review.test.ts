import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

// Taking a post back to draft from review: who may do it while a request is open or waiting for changes, and that the
// request ends with it. The requester is always the Editor of the seed.
const t = approvalDb();
const UNSCHEDULE = "SELECT app.post_unschedule($1, $2, $3::uuid[]) AS ids";

interface Held {
  ws: string;
  post: string;
  variants: string[];
  request: string;
}
async function held(state: string, requestedBy: string = U.editor): Promise<Held> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws);
    const planted = await plantPost(client, ws, { state: "needs_approval" });
    const request = await plantRequest(client, ws, { planted, policy, plan, state, requestedBy });
    return { ws, post: planted.post, variants: planted.variants, request };
  });
}
const unschedule = (who: string, h: Held) => t.exec(seat(who, h.ws), UNSCHEDULE, [h.ws, h.post, h.variants]);
const targetsOf = async (h: Held) =>
  (await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1 ORDER BY id", [h.post])).map(
    (row) => row.schedule_state,
  );
const requestOf = async (h: Held) =>
  (await t.rows("SELECT state, closed_reason FROM app.approval_requests WHERE id = $1", [h.request]))[0]
    ?.state;

describe("post_unschedule on a target held by an approval request", () => {
  it.each([
    { who: "editor", why: "the requester", state: "open" },
    { who: "owner", why: "an Owner", state: "open" },
    { who: "admin", why: "an Admin", state: "open" },
    { who: "editor", why: "the requester", state: "changes_requested" },
    { who: "owner", why: "an Owner", state: "changes_requested" },
    { who: "admin", why: "an Admin", state: "changes_requested" },
  ])("$why may take it to draft from $state, and the request ends as withdrawn", async ({ who, state }) => {
    const h = await held(state);
    const answer = await unschedule(U[who as keyof typeof U], h);
    expect(answer.error).toBeUndefined();
    expect([await targetsOf(h), await requestOf(h)]).toEqual([["draft"], "withdrawn"]);
    const post = await t.rows("SELECT status FROM app.posts WHERE id = $1", [h.post]);
    expect(post[0]?.status).toBe("draft");
  });

  it("a request waiting for changes ends with a withdrawn event that names who ended it", async () => {
    const h = await held("changes_requested");
    expect((await unschedule(U.admin, h)).error).toBeUndefined();
    const events = await t.rows(
      "SELECT payload FROM app.outbox WHERE workspace_id = $1 AND type = 'approval.withdrawn'",
      [h.ws],
    );
    expect(events.map((row) => row.payload)).toEqual([
      { request_id: h.request, post_id: h.post, reason: "unscheduled", actor_id: U.admin },
    ]);
  });

  it.each([
    { state: "open", requestedBy: U.admin },
    { state: "changes_requested", requestedBy: U.admin },
    { state: "changes_requested", requestedBy: U.owner },
  ])("an Editor who is not the requester is refused from $state (SH403), and nothing changes", async (o) => {
    const h = await held(o.state, o.requestedBy);
    const answer = await unschedule(U.editor, h);
    expect(answer.error?.code).toBe("SH403");
    expect([await targetsOf(h), await requestOf(h)]).toEqual([["needs_approval"], o.state]);
  });

  it.each([{ who: "approver" }, { who: "viewer" }])(
    "a $who cannot take it to draft at all, whoever asked",
    async ({ who }) => {
      const h = await held("open");
      const answer = await unschedule(U[who as keyof typeof U], h);
      expect(answer.error).toBeDefined();
      expect([await targetsOf(h), await requestOf(h)]).toEqual([["needs_approval"], "open"]);
    },
  );

  it("a target whose request is decided or withdrawn moves for any Editor, as it did before", async () => {
    const h = await held("approved", U.admin);
    const answer = await unschedule(U.editor, h);
    expect(answer.error).toBeUndefined();
    expect(await targetsOf(h)).toEqual(["draft"]);
  });
});

describe("a request that holds other targets of the post", () => {
  it.each(["open", "changes_requested"])(
    "an Editor who is not the requester is refused for a free target while the %s request of another holds a second one",
    async (state) => {
      const h = await t.admin(async (client) => {
        const ws = await freshWorkspace(client);
        const { policy, plan } = await plantPolicy(client, ws);
        const channels = [await plantChannel(client, ws), await plantChannel(client, ws)];
        const planted = await plantPost(client, ws, { state: "needs_approval", channels });
        const [free, heldVariant] = planted.variants as [string, string];
        const request = await plantRequest(client, ws, {
          planted: { ...planted, variants: [heldVariant] },
          policy,
          plan,
          state,
          requestedBy: U.admin,
        });
        return { ws, post: planted.post, variants: [free], request };
      });
      const answer = await unschedule(U.editor, h);
      expect(answer.error?.code).toBe("SH403");
      expect([await targetsOf(h), await requestOf(h)]).toEqual([["needs_approval", "needs_approval"], state]);
    },
  );
});
