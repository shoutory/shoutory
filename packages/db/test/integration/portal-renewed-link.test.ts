import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, requestId, SCHEDULE } from "../support/approval-db.js";
import { plantPost, seat } from "../support/approval-seed.js";
import { approvedByClient, force, type HeldWorld, HOLD, holdParams, markOf } from "../support/hold-seed.js";
import { snapshotHash } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";
import { portalCtx, portalExec } from "../support/portal-seed.js";

// A link issued again carries the posts its contact approved that have not gone out, and nothing else.
const t = approvalDb();

const ISSUE = "SELECT app.issue_portal_grant($1, $2, $3, $4::jsonb, $5, $6) AS id";
const NEW_LINK = "SELECT * FROM app.portal_request_new_link($1, $2, $3, $4)";
const LIST = "SELECT post_id FROM app.portal_review_list($1, true, NULL)";
const digest = (text: string) => createHash("sha256").update(`${text}-${randomUUID()}`).digest();

type Caller = "issue_portal_grant" | "portal_request_new_link";
const CALLERS: Caller[] = ["issue_portal_grant", "portal_request_new_link"];

// An items link issued again names another post only; a scope link covers only the requests still open.
async function issueAgain(w: HeldWorld, contact = w.client.contact): Promise<string> {
  const other = await t.admin((admin) => plantPost(admin, w.ws));
  const items = JSON.stringify([{ post_id: other.post, version_id: other.version }]);
  const expires = new Date(Date.now() + 14 * 86_400_000).toISOString();
  const answer = await t.exec(seat(U.admin, w.ws), ISSUE, [
    w.ws,
    contact,
    "items",
    items,
    digest("issue"),
    expires,
  ]);
  if (answer.error) throw new Error(`no new link: ${answer.error.message}`);
  return answer.rows[0]?.id as string;
}
async function askAgain(w: HeldWorld): Promise<string> {
  const token = digest("old");
  await force(
    t,
    `UPDATE app.portal_grants SET scope = 'workspace_review_scope', token_hash = $2, token_consumed_at = now()
     WHERE id = $1`,
    [w.client.grant, token],
  );
  const answer = await t.exec({ principalKind: "job", jobPurpose: "portal_link" }, NEW_LINK, [
    token,
    digest("new"),
    requestId(),
    Buffer.alloc(32, 3),
  ]);
  if (answer.error || !answer.rows[0]) throw new Error(`no new link: ${answer.error?.message}`);
  return answer.rows[0].grant_id as string;
}
const renew = (caller: Caller, w: HeldWorld) =>
  caller === "issue_portal_grant" ? issueAgain(w) : askAgain(w);

const carried = (grant: string, post: string) =>
  t.rows(
    "SELECT version_id FROM app.client_review_items WHERE grant_id = $1 AND post_id = $2 AND revoked_at IS NULL",
    [grant, post],
  );

describe("a link issued again", () => {
  it.each(CALLERS)("%s: carries the approved post, and the new link can hold it", async (caller) => {
    const w = await approvedByClient(t);
    const grant = await renew(caller, w);
    expect(await carried(grant, w.post)).toEqual([{ version_id: w.version }]);
    const answer = await portalExec(t.pool("app"), portalCtx(w.ws, grant), "review", HOLD, holdParams(w));
    expect(answer.error?.message).toBeUndefined();
    expect((await markOf(t, w.variant)).held_by).toBe(w.client.contact);
  });

  // The approved version is still the one that goes out until the new text is scheduled.
  it("carries the approved version of a post whose newer text is only saved", async () => {
    const w = await approvedByClient(t);
    await editedSince(w);
    expect(await carried(await issueAgain(w), w.post)).toEqual([{ version_id: w.version }]);
  });
});

const editedSince = async (w: HeldWorld) => {
  const snapshot = {
    version: 1,
    draft: {
      variants: [
        {
          channel_id: w.channel,
          locale: null,
          post_type: "text",
          text: "changed after the approval",
          parts: [],
          settings: {},
          media: [],
        },
      ],
    },
    resolved: { variants: [] },
    media: {},
    manifestDigest: {},
  };
  const answer = await t.exec(
    seat(U.editor, w.ws),
    "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)",
    [w.ws, w.post, w.version, JSON.stringify(snapshot), snapshotHash(`renewed-${w.post}`)],
  );
  if (answer.error) throw new Error(`no edit: ${answer.error.message}`);
  return answer.rows[0]?.version_id as string;
};
// Scheduling the new text asks approval again, so the approved version is no longer the one to be sent.
const scheduledAgain = async (w: HeldWorld) => {
  const version = await editedSince(w);
  const answer = await t.exec(seat(U.editor, w.ws), SCHEDULE, [w.ws, w.post, null, version]);
  if (answer.error) throw new Error(`not scheduled again: ${answer.error.message}`);
};
const sent = (w: HeldWorld) =>
  force(t, "UPDATE app.post_variants SET schedule_state = 'settled', published_at = now() WHERE id = $1", [
    w.variant,
  ]);

// These hold today and have to keep holding once approved posts are carried.
describe("a link issued again does not carry", () => {
  it("a post another contact approved", async () => {
    const w = await approvedByClient(t);
    expect(await carried(await issueAgain(w, w.bystander.contact), w.post)).toEqual([]);
  });

  it.each<[string, (w: HeldWorld) => Promise<unknown>]>([
    ["a post edited and scheduled again since the approval", scheduledAgain],
    ["a post that has gone out", sent],
  ])("%s", async (_title, change) => {
    const w = await approvedByClient(t);
    await change(w);
    expect(await carried(await issueAgain(w), w.post)).toEqual([]);
  });

  it("a post of another workspace", async () => {
    const [mine, theirs] = [await approvedByClient(t), await approvedByClient(t)];
    expect(await carried(await issueAgain(mine), theirs.post)).toEqual([]);
  });
});

const UNSENT = "SELECT post_id, held FROM app.portal_review_list($1, false, NULL, true)";
const VIEW = "SELECT app.portal_review_view($1, $2) AS view";
const seenBy = (w: HeldWorld, grant: string, sql: string, params: unknown[]) =>
  portalExec(t.pool("app"), portalCtx(w.ws, grant), "review", sql, params);
const unsentOf = async (w: HeldWorld, grant: string) => (await seenBy(w, grant, UNSENT, [w.ws])).rows;
const viewOf = async (w: HeldWorld, grant: string) =>
  (await seenBy(w, grant, VIEW, [w.ws, w.request])).rows[0]?.view as Record<string, unknown>;

describe("the posts a client approved that have not gone out", () => {
  it("are listed under a renewed link, with the client's own approval and no undo", async () => {
    const w = await approvedByClient(t);
    const grant = await issueAgain(w);
    expect(await unsentOf(w, grant)).toEqual([{ post_id: w.post, held: false }]);
    expect(await viewOf(w, grant)).toMatchObject({
      can_hold: true,
      held: false,
      undo_until: null,
      decisions: [{ decision: "approve" }],
      sends: { [w.variant]: "held" },
    });
  });

  it("stay listed, marked on hold, once held", async () => {
    const w = await approvedByClient(t);
    await seenBy(w, w.client.grant, HOLD, holdParams(w));
    expect(await unsentOf(w, w.client.grant)).toEqual([{ post_id: w.post, held: true }]);
    expect(await viewOf(w, w.client.grant)).toMatchObject({ can_hold: false, held: true });
  });

  it.each<[string, (w: HeldWorld) => Promise<unknown>]>([
    ["gone out", sent],
    ["been edited and scheduled again", scheduledAgain],
  ])("no longer include a post that has %s", async (_title, change) => {
    const w = await approvedByClient(t);
    await change(w);
    expect(await unsentOf(w, w.client.grant)).toEqual([]);
    expect(await viewOf(w, w.client.grant)).toMatchObject({ can_hold: false });
  });

  it("are not another contact's to hold", async () => {
    const w = await approvedByClient(t);
    expect(await unsentOf(w, w.bystander.grant)).toEqual([]);
    expect(await viewOf(w, w.bystander.grant)).toMatchObject({ can_hold: false, sends: {} });
  });
});

describe("the client's history", () => {
  it("still lists only the decisions made under the current link", async () => {
    const w = await approvedByClient(t);
    const grant = await issueAgain(w);
    const listed = await portalExec(t.pool("app"), portalCtx(w.ws, grant), "review", LIST, [w.ws]);
    expect(listed.error?.message).toBeUndefined();
    expect(listed.rows).toEqual([]);
    const before = await t.rows("SELECT 1 FROM app.approval_decisions WHERE request_id = $1", [w.request]);
    expect(before).toHaveLength(1);
  });
});
