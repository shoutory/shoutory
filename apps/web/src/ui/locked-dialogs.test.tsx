import { afterEach, describe, expect, it } from "vitest";
import { channelPage, click, closeApp, json, openApp, reveal, roleOf, settle } from "../../test/support/app";
import { inboxPage, inboxRow, REQ, requestView } from "../../test/support/approval-api";
import {
  byId,
  type Call,
  CH,
  CHANNELS,
  callsOf,
  POST,
  stubComposerApi,
  typeInto,
} from "../../test/support/composer-api";

// A locked dialog ignores a close while its write has no answer, so its Cancel has to say it is held.
afterEach(() => {
  localStorage.clear();
  closeApp();
});

const POLICY = {
  id: "policy-1",
  version: 4,
  deletes_need_approval: true,
  covered_origins: null,
  updated_at: "2026-12-01T09:00:00.000Z",
  steps: [
    { step_no: 1, kind: "role", role_key: "admin", min_approvals: 1, approver_ids: [], contact_ids: [] },
  ],
};
const QUEUE = {
  id: "queue-1",
  name: "Morning posts",
  tz: "Europe/Berlin",
  paused: false,
  version: 1,
  slots: [{ weekday: 1, local_time: "09:00" }],
  channel_ids: [CH.short],
};
const RULE = {
  id: "rule-1",
  name: "Monday news",
  template_post_id: POST,
  rule: "FREQ=WEEKLY;BYDAY=MO",
  local_time: "09:00",
  tz: "Europe/Berlin",
  starts_on: "2027-01-04",
  active: true,
  pause_reason: null,
  version: 1,
  last_expanded_local: null,
  replaceable_count: 0,
};
const DRAFT = {
  id: POST,
  status: "draft",
  author_kind: "user",
  updated_at: "2027-01-01T00:00:00Z",
  excerpt: "Weekly news text",
  targets: [],
};
const FEED = {
  id: "feed-1",
  url: "https://news.example.test/feed.xml",
  interval_minutes: 60,
  active: true,
  pause_reason: null,
  failures: 0,
  last_status: "ok",
  last_counts: { created: 2, failed: 0, listed: 10 },
  last_fetched_at: "2026-11-27T10:00:00.000Z",
  next_fetch_at: "2026-11-27T11:00:00.000Z",
  version: 3,
  channels: [{ id: CH.short, name: "Short One" }],
  queue_id: null,
  daily_cap: 10,
};
const PREFERENCES = {
  groups: [],
  target_kinds: [{ kind: "slack", name: "Slack" }],
  digest: { frequency: null, local_time: null, zone: null, workspace_zone: "UTC", last_state: null },
};

const READS: Record<string, () => Response> = {
  "approval-policy": () => json({ data: { policy: POLICY, approval_required: true } }),
  [`approval-requests/${REQ(1)}`]: () => json({ data: requestView() }),
  "approval-requests": () => inboxPage([inboxRow(1), inboxRow(2)]),
  queues: () => json({ data: [QUEUE] }),
  "queues/queue-1/impact": () => json({ data: { held: 3, would_miss: [], truncated: false } }),
  "recurrence-rules": () => json({ data: [RULE] }),
  posts: () => json({ data: [DRAFT], meta: { next_cursor: null } }),
  "rss-feeds": () => json({ data: { items: [FEED] } }),
  "notification-preferences": () => json({ data: PREFERENCES }),
  "notification-targets": () => json({ data: [] }),
};

// Reads answer at once; every write stays open. The count asked before approval is turned off changes nothing.
function answer(call: Call): Response | Promise<Response> | undefined {
  if (call.method === "GET") return READS[call.path]?.();
  if (call.path === "approval-policy/deactivate" && !(call.body as { confirm: boolean }).confirm) {
    return json({ data: { waiting: 0, drafted: 0, deactivated: false } });
  }
  return new Promise<Response>(() => undefined);
}

const press = async (id: string) => {
  await click(await reveal(id));
  await settle();
};
const fillTarget = async () => {
  await press("target-add");
  typeInto(byId("target-name") as HTMLInputElement, "Alerts");
  typeInto(byId("target-url") as HTMLInputElement, "https://hooks.example.test/services/a/b/c");
  await click(document.querySelector('[data-testid="target-group-post_failed"] input') as HTMLElement);
  await press("target-save");
};
const bulkApprove = async () => {
  await click(document.querySelector('thead input[type="checkbox"]') as HTMLElement);
  await settle();
  await press("approval-bulk");
  await press("approval-bulk-confirm");
};
const rejectRequest = async () => {
  await press("approval-reject");
  typeInto(byId("approval-note") as HTMLTextAreaElement, "Fix the date");
  await settle();
  await press("approval-dialog-confirm");
};
const pressing =
  (...ids: string[]) =>
  async () => {
    for (const id of ids) await press(id);
  };

const DIALOGS: [string, string, () => Promise<void>, string, string][] = [
  [
    "turning approval off",
    "/w/w1/settings/approval-policy",
    pressing("approval-off", "approval-off-confirm"),
    "POST",
    "deactivate",
  ],
  ["a decision on a request", `/w/w1/approvals/${REQ(1)}`, rejectRequest, "POST", "/decide"],
  ["approving several", "/w/w1/approvals", bulkApprove, "POST", "bulk-approve"],
  [
    "a queue's delete",
    "/w/w1/queues",
    pressing("queue-delete", "queue-impact-confirm"),
    "DELETE",
    "queues/queue-1",
  ],
  ["the queue editor", "/w/w1/queues", pressing("queue-edit", "queue-save"), "PUT", "queues/queue-1"],
  [
    "the recurring post editor",
    "/w/w1/recurring",
    pressing("recurring-edit", "recurring-save"),
    "PUT",
    "recurrence-rules/rule-1",
  ],
  [
    "a feed's settings",
    "/w/w1/rss",
    pressing("rss-queue-change", "rss-queue-save"),
    "PATCH",
    "rss-feeds/feed-1",
  ],
  ["a team chat target", "/w/w1/settings/notifications", fillTarget, "POST", "notification-targets"],
];

const cancel = () =>
  [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button, [role="alertdialog"] button'),
  ].find((button) => button.textContent === "Cancel");

describe("Cancel in a dialog whose write has no answer yet", () => {
  it.each(DIALOGS)("is marked unavailable: %s", async (_name, address, write, method, sent) => {
    const stub = stubComposerApi({
      workspaces: roleOf("admin"),
      channelList: () => channelPage(CHANNELS, null, []),
      answer,
    });
    await openApp(address, "en");
    await settle();
    await write();
    expect(callsOf(stub, method, sent).length).toBeGreaterThan(0);
    expect(cancel()?.getAttribute("aria-disabled")).toBe("true");
  });
});
