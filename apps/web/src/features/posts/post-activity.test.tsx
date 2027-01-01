import { afterEach, describe, expect, it } from "vitest";
import { closeApp, openApp, settle, uuidWorkspaces } from "../../../test/support/app";
import { detailAnswer, detailTarget, POST_WS, postId, stubPostApi } from "../../../test/support/post-api";

afterEach(closeApp);

const entry = (action: string, actor: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  at: "2026-12-02T10:00:00.000Z",
  action,
  actor,
  ...more,
});
const member = { type: "member", name: "Dana" };

async function visit(entries: unknown[], extra: Record<string, unknown> = {}, locale: "en" | "ar" = "en") {
  const activity = { entries, older_removed: false, has_more: false, ...extra };
  stubPostApi({
    workspaces: uuidWorkspaces(),
    postDetail: () => detailAnswer([detailTarget()], { activity }),
  });
  const { host } = await openApp(`/w/${POST_WS}/posts/${postId(1)}`, locale);
  await settle();
  const section = host.querySelector<HTMLElement>('[data-testid="post-activity"]');
  const rows = [...host.querySelectorAll<HTMLElement>('[data-testid="activity-entry"]')];
  return { section, rows };
}

describe("the activity of a post", () => {
  it.each([
    ["post.created", "Created the post"],
    ["post.edited", "Edited the post"],
    ["post.scheduled", "Scheduled the post"],
    ["post.publish_now", "Asked to publish now"],
    ["post.queued", "Added the post to a queue"],
    ["post.unscheduled", "Removed the schedule"],
    ["post.rescheduled", "Moved the schedule"],
    ["post.discarded", "Discarded the post"],
    ["post.resumed", "Resumed the unpublished parts"],
    ["post.edit_requested", "Asked to edit the published post"],
    ["post.delete_requested", "Asked to delete the published post"],
    ["approval.requested", "Sent the post for approval"],
    ["approval.decided", "Decided on the post"],
    ["approval.undone", "Undid a decision"],
    ["approval.withdrawn", "Withdrew the approval request"],
    ["approval.ask_cancelled", "Cancelled a request to approve"],
    ["operation.cancelled", "Cancelled publishing"],
    ["operation.resolved", "Settled an unconfirmed result"],
    ["post.held", "Put the post on hold"],
    ["post.released", "Released the hold"],
    ["post.went_out", "Recorded that the post had gone out"],
  ])("words %s", async (action, words) => {
    const { rows } = await visit([entry(action, member)]);
    expect(rows[0]?.textContent).toContain(words);
    expect(rows[0]?.textContent).not.toContain(action);
  });

  it.each([
    ["attest_published", "Said the post had gone out"],
    ["drop", "Chose not to send it"],
    ["confirm_removed", "Confirmed it was removed"],
  ])("words what was chosen: %s", async (resolution, words) => {
    const { rows } = await visit([entry("operation.resolved", member, { resolution })]);
    expect(rows[0]?.textContent).toContain(words);
  });

  it.each([
    ["approve", "Approved the post"],
    ["request_changes", "Asked for changes"],
    ["reject", "Rejected the post"],
  ])("words the decision %s", async (decision, words) => {
    const { rows } = await visit([entry("approval.decided", member, { decision })]);
    expect(rows[0]?.textContent).toContain(words);
  });
});

describe("who and when in the activity", () => {
  it.each([
    [{ type: "member", name: "Dana" }, "Dana"],
    [{ type: "member", name: null }, "Removed member"],
    [{ type: "client", name: null }, "Client"],
    [{ type: "api_key", name: "Nightly job" }, "Nightly job"],
    [{ type: "app", name: null }, "Removed key or app"],
    [{ type: "removed", name: null }, "Removed key or app"],
  ])("names the actor %o", async (actor, words) => {
    const { rows } = await visit([entry("post.created", actor)]);
    expect(rows[0]?.textContent).toContain(words);
  });

  it.each([
    [{ name: "Dana" }, "through a link Dana handed over"],
    [{ name: null }, "through a link Removed member handed over"],
  ])("says who handed over the link a client decided through: %o", async (handed_by, words) => {
    const client = { type: "client", name: "Acme Client" };
    const { rows } = await visit([entry("approval.decided", client, { decision: "approve", handed_by })]);
    expect(rows[0]?.textContent?.replace(/[⁦-⁩]/g, "")).toContain(words);
  });

  it("keeps the order given, newest first, sets a name apart and writes the time in the person's zone", async () => {
    localStorage.setItem("shoutory.zone", "Africa/Cairo");
    const { rows } = await visit([entry("post.edited", member), entry("post.created", member)]);
    expect(rows.map((row) => row.textContent?.includes("Created"))).toEqual([false, true]);
    expect(rows[0]?.querySelector('bdi[dir="auto"]')?.textContent).toBe("Dana");
    expect(rows[0]?.querySelector("time")?.textContent).toBe("December 2, 2026 at 12:00 PM");
  });

  it.each([
    ["older_removed", "Older entries were removed"],
    ["has_more", "its creation and the latest nineteen"],
  ])("says when %s", async (flag, words) => {
    const { section } = await visit([entry("post.edited", member)], { [flag]: true });
    expect(section?.textContent).toContain(words);
  });

  it("is worded in Arabic", async () => {
    const { section } = await visit([entry("post.created", member)], {}, "ar");
    expect(section?.textContent).toContain("النشاط");
    expect(section?.textContent).toContain("أنشأ المنشور");
  });
});
