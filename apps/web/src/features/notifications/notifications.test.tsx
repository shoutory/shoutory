import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECT_WS,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  settle,
  uuidWorkspaces,
} from "../../../test/support/app";
import { type ChannelApi, stubChannelApi } from "../../../test/support/channel-api";

afterEach(closeApp);

const PATH = `/w/${CONNECT_WS}/notifications`;
const SUBJECT = "0190a000-0000-7000-8000-0000000009a1";
const idOf = (n: number) => `0190a000-0000-7000-8000-00000000b${String(n).padStart(3, "0")}`;

const notice = (n: number, change: Record<string, unknown> = {}) => ({
  id: idOf(n),
  kind: "needs_human",
  subject_id: SUBJECT,
  level: "escalation_0",
  vars: { name: "Acme Page" },
  created_at: "2026-11-27T10:00:00.000Z",
  read_at: null,
  ...change,
});
const page = (rows: unknown[], next: string | null = null) =>
  json({ data: rows, meta: { next_cursor: next } });

async function visit(api: ChannelApi = {}, locale: "en" | "ar" = "en", path = PATH) {
  const stub = stubChannelApi({ workspaces: uuidWorkspaces(), ...api });
  const opened = await openApp(path, locale);
  await settle();
  return { stub, ...opened };
}
const state = (host: ParentNode) => host.querySelector<HTMLElement>('[data-testid="notices-state"]');
const rows = (host: ParentNode) => [...host.querySelectorAll<HTMLElement>('[data-testid="notice"]')];
const byId = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("the notices page", () => {
  it("is all caught up when there is nothing", async () => {
    const { host } = await visit({ notices: () => page([]) });
    expect(state(host)?.dataset.state).toBe("empty");
    expect(host.querySelector('[data-kind="cleared"] h2')?.textContent).toBe("You are all caught up");
  });

  it("leads to the notification settings of its workspace", async () => {
    const { host } = await visit({ notices: () => page([]) });
    const link = byId(host, "notification-settings-link");
    expect(link?.getAttribute("href")).toBe(`/w/${CONNECT_WS}/settings/notifications`);
  });

  it("shows a loading line while the first page is read", async () => {
    const { host } = await visit({ notices: () => new Promise<Response>(() => undefined) });
    expect(state(host)?.dataset.state).toBe("loading");
    expect(host.querySelector('[role="status"]')).not.toBeNull();
  });

  it("says a failed read failed and reads again on Try again", async () => {
    let failing = true;
    const { host } = await visit({
      notices: () => (failing ? refusal("internal_error", 500) : page([notice(1)])),
    });
    expect(state(host)?.dataset.state).toBe("failed");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    failing = false;
    click(byId(host, "notices-retry") as HTMLElement);
    await settle();
    expect(rows(host)).toHaveLength(1);
  });

  it("answers a workspace that is not the person's with the not-found page and reads nothing", async () => {
    const other = "0190a000-0000-7000-8000-0000000000c2";
    const { host, stub } = await visit({}, "en", `/w/${other}/notifications`);
    expect(byId(host, "not-found")).not.toBeNull();
    expect(stub.mock.calls.filter(([url]) => url.includes("/notifications"))).toHaveLength(0);
  });

  it("is reached from the bell alone", async () => {
    const { host } = await visit({ notices: () => page([]) });
    expect(host.querySelector('header [data-testid="bell"]')).not.toBeNull();
    expect(host.querySelector(`nav a[href="${PATH}"]`)).toBeNull();
  });
});

const home = `/w/${CONNECT_WS}`;

const SENTENCES: [string, string, Record<string, unknown>, RegExp, string][] = [
  [
    "token_expiry",
    "g1:14d",
    { name: "Acme Page" },
    /^Access to .*Acme Page.* ends in 14 days/,
    `${home}/channels`,
  ],
  ["token_expiry", "g2:1d", { name: "Acme Page", days: 1 }, /ends in 1 day\b/, `${home}/channels`],
  ["token_expiry", "g1:7d", {}, /^Access to a channel ends in 7 days/, `${home}/channels`],
  ["token_expiry", "g3:7d", { days: 3 }, /^Access to a channel ends in 3 days/, `${home}/channels`],
  [
    "reconnect_deadline",
    "g1:7d",
    { name: "Acme Page", days: 7 },
    /Acme Page.* is not connected\. Its waiting posts are kept for 7 more days.*your answer/,
    `${home}/channels`,
  ],
  [
    "reconnect_deadline",
    "g1:30d",
    { name: "Acme Page", days: 30 },
    /Acme Page.* is not connected\. Its waiting posts are kept for 30 more days/,
    `${home}/channels`,
  ],
  [
    "channel_at_risk",
    "e1",
    { name: "Acme Page" },
    /The network refused our connection to .*Acme Page.* at the last check\. Posts to it may not go out\./,
    `${home}/channels`,
  ],
  [
    "approval_reminder",
    "due",
    { post_id: "p9" },
    /^A post still needs your approval, and its time is near\.$/,
    `${home}/approvals/${SUBJECT}`,
  ],
  [
    "post_published",
    "d1798000000",
    { name: "Autumn sale", published: 2, channels: 3, post_id: SUBJECT },
    /^Your post .*Autumn sale.* went out on 2 of 3 channels\.$/,
    `${home}/posts/${SUBJECT}`,
  ],
  [
    "post_published",
    "d1798000000",
    { published: 1, channels: 1, post_id: SUBJECT },
    /^Your post went out\.$/,
    `${home}/posts/${SUBJECT}`,
  ],
  [
    "needs_human",
    "escalation_0",
    { name: "Acme Page" },
    /^A post to .*Acme Page.* needs your decision/,
    `${home}/posts`,
  ],
  ["unverified", "escalation_0", { name: "Acme Page" }, /Acme Page.* is not confirmed/, `${home}/posts`],
  ["held_media", "1d", { name: "Acme Page" }, /Acme Page.* is waiting for its media/, `${home}/posts`],
  [
    "drafts_day_30",
    "30d",
    { name: "Acme Page" },
    /Posts held for .*Acme Page.* are back in your drafts/,
    `${home}/posts/${SUBJECT}`,
  ],
  [
    "feed_failing",
    "s0",
    { name: "feed.example.test" },
    /The feed .*feed\.example\.test.* has stopped posting/,
    `${home}/rss`,
  ],
  [
    "target_failing",
    "e1796508311189",
    { name: "Team room" },
    /The team chat .*Team room.* keeps failing/,
    `${home}/settings/notifications`,
  ],
  [
    "operation_missed",
    "missed",
    { name: "Acme Page", post_id: "p9" },
    /^A post to .*Acme Page.* was not published in time\.$/,
    `${home}/posts/p9`,
  ],
  [
    "operation_missed",
    "missed",
    { name: "Acme Page", post_id: "p9", reason: "provider_not_accepting" },
    /^A post to .*Acme Page.* was not accepted before its time passed, so it was not published\.$/,
    `${home}/posts/p9`,
  ],
  [
    "operation_failed",
    "failed",
    { name: "Acme Page", post_id: "p9", operation_kind: "edit" },
    /^A change to a post on .*Acme Page.* could not be made\.$/,
    `${home}/posts/p9`,
  ],
  [
    "operation_failed",
    "failed",
    { name: "Acme Page", post_id: "p9", operation_kind: "delete" },
    /^A post on .*Acme Page.* could not be deleted\. It is still there\.$/,
    `${home}/posts/p9`,
  ],
  [
    "operation_missed",
    "missed",
    { name: "Acme Page", post_id: "p9", operation_kind: "edit" },
    /^A change to a post on .*Acme Page.* was not tried in time\.$/,
    `${home}/posts/p9`,
  ],
  [
    "operation_missed",
    "missed",
    { name: "Acme Page", post_id: "p9", operation_kind: "delete" },
    /^A post on .*Acme Page.* was not deleted in time\. It is still there\.$/,
    `${home}/posts/p9`,
  ],
  ["webhook_disabled", "v5", {}, /webhook endpoint was turned off/, `${home}/settings/webhooks`],
  [
    "ai_key_failing",
    "attention",
    { provider: "openai", key_source: "workspace" },
    /^.?OpenAI.? refused this workspace's key\. AI features that use it do not work\. Replace the key\.$/,
    `${home}/settings/agents#ai-keys`,
  ],
  [
    "ai_key_failing",
    "attention",
    { provider: "openai_compatible", key_source: "org" },
    /^.?OpenAI-compatible server.? refused the organization key this workspace uses\. AI features that use it do not work\. Ask an organization Owner or Admin to replace it\.$/,
    `${home}/settings/agents#ai-keys`,
  ],
  [
    "client_hold",
    "held",
    { post_id: "p9" },
    /^A client put a post on hold\. It is not sent until someone releases it\.$/,
    `${home}/posts/${SUBJECT}`,
  ],
  [
    "operation_late_evidence",
    "late_evidence",
    { name: "Acme Page", post_id: "p9", replacement_stopped: true },
    /^A post to .*Acme Page.* was confirmed after its time\. The replacement was stopped, so it is not sent twice\.$/,
    `${home}/posts/p9`,
  ],
  [
    "approval_changes_requested",
    "decided",
    { post_id: "p9" },
    /^Changes were requested/,
    `${home}/approvals/${SUBJECT}`,
  ],
  [
    "approval_rejected",
    "decided",
    { post_id: "p9" },
    /^Your post was rejected\.$/,
    `${home}/approvals/${SUBJECT}`,
  ],
  [
    "approval_no_approver",
    "no_approver",
    { post_id: "p9" },
    /^No member can approve a post that is waiting, so it will not go out\. Open it to check\.$/,
    `${home}/posts/p9`,
  ],
];

describe("a refused AI key in Arabic", () => {
  it.each([
    [
      "workspace",
      /^رفض .?OpenAI.? مفتاح مساحة العمل هذه\. لا تعمل مزايا الذكاء الاصطناعي التي تستخدم هذا المفتاح\. استبدله\.$/,
    ],
    ["org", /مفتاح المؤسسة الذي تستخدمه مساحة العمل هذه\..*مالكي المؤسسة أو مديريها استبداله\.$/],
  ] as const)("says whose key it is and what to do, for the %s key", async (key_source, words) => {
    const vars = { provider: "openai", key_source };
    const one = notice(1, { kind: "ai_key_failing", level: "attention", vars });
    const { host } = await visit({ notices: () => page([one]) }, "ar");
    expect(rows(host)[0]?.querySelector("p")?.textContent).toMatch(words);
  });
});

describe("one sentence and one next step per kind", () => {
  it.each(SENTENCES)("%s at level %s", async (kind, level, vars, words, href) => {
    const { host } = await visit({ notices: () => page([notice(1, { kind, level, vars })]) });
    const [row] = rows(host);
    expect(row?.dataset.kind).toBe(kind);
    expect(row?.querySelector("p")?.textContent).toMatch(words);
    expect(row?.querySelector("a")?.getAttribute("href")).toBe(href);
    expect(row?.querySelector("time")?.getAttribute("datetime")).toBe("2026-11-27T10:00:00.000Z");
  });
});

describe("reminders and links", () => {
  it.each([
    ["escalation_0", false],
    ["escalation_1", true],
    ["escalation_4", true],
  ])("a needs_human notice at %s is a reminder: %s", async (level, reminder) => {
    const { host } = await visit({ notices: () => page([notice(1, { level })]) });
    expect(rows(host)[0]?.querySelector("p")?.textContent?.startsWith("Reminder: ")).toBe(reminder);
  });

  it.each<[string, string, string]>([
    ["needs_human", "escalation_0", "منشور على ⁨Acme Page⁩ ينتظر قرارك."],
    ["needs_human", "escalation_2", "تذكير: منشور على ⁨Acme Page⁩ ينتظر قرارك."],
    ["unverified", "escalation_1", "تذكير: لم يتأكد نشر منشور على ⁨Acme Page⁩."],
    ["reconnect_deadline", "g1:30d", "⁨Acme Page⁩ غير متصلة. تُحفظ منشوراتها المنتظرة 30 يومًا آخر."],
    [
      "channel_at_risk",
      "e1",
      "رفضت الشبكة اتصالنا بالقناة ⁨Acme Page⁩ في آخر فحص، وقد لا تُنشر المنشورات الموجّهة إليها.",
    ],
  ])("a %s notice at %s reads as one Arabic sentence", async (kind, level, words) => {
    const { host } = await visit(
      {
        notices: () => page([notice(1, { kind, level, vars: { name: "Acme Page" } })]),
      },
      "ar",
    );
    expect(rows(host)[0]?.querySelector("p")?.textContent).toContain(words);
  });

  it.each([
    ["operation_failed", "edit", "تعذّر تعديل منشور على ⁨Acme Page⁩."],
    ["operation_failed", "delete", "تعذّر حذف منشور على ⁨Acme Page⁩، وما زال هناك."],
    ["operation_missed", "edit", "فات وقت تعديل منشور على ⁨Acme Page⁩ قبل محاولة تنفيذه."],
    ["operation_missed", "delete", "لم يُحذف منشور على ⁨Acme Page⁩ في وقته، وما زال هناك."],
  ])("says in Arabic what %s means for the %s", async (kind, operation_kind, words) => {
    const vars = { name: "Acme Page", operation_kind };
    const { host } = await visit({ notices: () => page([notice(1, { kind, vars })]) }, "ar");
    expect(rows(host)[0]?.querySelector("p")?.textContent).toContain(words);
  });

  it("says in Arabic that the network did not accept a missed post", async () => {
    const vars = { name: "Acme Page", reason: "provider_not_accepting" };
    const { host } = await visit(
      { notices: () => page([notice(1, { kind: "operation_missed", level: "missed", vars })]) },
      "ar",
    );
    expect(rows(host)[0]?.querySelector("p")?.textContent).toContain(
      "لم تستقبل المنصة المنشور الموجّه إلى ⁨Acme Page⁩ قبل انتهاء مهلته، فلم يُنشر.",
    );
  });
});

describe("notices read in Arabic", () => {
  it("says in Arabic that a post still waits for approval", async () => {
    const { host } = await visit(
      { notices: () => page([notice(1, { kind: "approval_reminder", level: "due" })]) },
      "ar",
    );
    expect(rows(host)[0]?.querySelector("p")?.textContent).toBe(
      "ما زال منشور ينتظر موافقتك، وقد اقترب موعده.",
    );
  });

  it("says in Arabic on how many channels a post went out", async () => {
    const vars = { name: "Autumn sale", published: 2, channels: 3 };
    const { host } = await visit(
      { notices: () => page([notice(1, { kind: "post_published", level: "d1798000000", vars })]) },
      "ar",
    );
    expect(rows(host)[0]?.querySelector("p")?.textContent).toBe(
      "نُشر منشورك «\u2068Autumn sale\u2069» على 2 من أصل 3 من القنوات.",
    );
  });

  it("says in Arabic that the replacement was stopped", async () => {
    const vars = { name: "Acme Page", replacement_stopped: true };
    const { host } = await visit(
      { notices: () => page([notice(1, { kind: "operation_late_evidence", level: "late_evidence", vars })]) },
      "ar",
    );
    expect(rows(host)[0]?.querySelector("p")?.textContent).toBe(
      "تأكّد نشر منشور على \u2068Acme Page\u2069 بعد موعده. أوقفنا النسخة البديلة حتى لا يُنشر مرتين.",
    );
  });

  it("links a channel notice to the channels page, never by its credential subject", async () => {
    const { host } = await visit({
      notices: () => page([notice(1, { kind: "token_expiry", level: "g1:7d" })]),
    });
    expect(rows(host)[0]?.querySelector("a")?.getAttribute("href")).not.toContain(SUBJECT);
  });

  it("says plainly that a kind it does not know needs attention, with no link", async () => {
    const { host } = await visit({ notices: () => page([notice(1, { kind: "from_the_future" })]) });
    expect(rows(host)[0]?.querySelector("p")?.textContent).toBe("Something needs your attention.");
    expect(rows(host)[0]?.querySelector("a")).toBeNull();
  });
});

describe("Show more", () => {
  const first = () => page([notice(2), notice(1)], idOf(1));

  it("follows the cursor, appends the older page and goes away at the last page", async () => {
    const seen: (string | null)[] = [];
    const { host } = await visit({
      notices: (query) => {
        seen.push(query.get("cursor"));
        return query.get("cursor") === idOf(1) ? page([notice(0)]) : first();
      },
    });
    expect(rows(host)).toHaveLength(2);
    click(byId(host, "notices-more") as HTMLElement);
    await settle();
    expect(rows(host)).toHaveLength(3);
    expect(seen).toEqual([null, idOf(1)]);
    expect(byId(host, "notices-more")).toBeNull();
  });

  it("keeps the rows and says so when the next page fails", async () => {
    const { host } = await visit({
      notices: (query) => (query.get("cursor") === null ? first() : refusal("internal_error", 500)),
    });
    click(byId(host, "notices-more") as HTMLElement);
    await settle();
    expect(rows(host)).toHaveLength(2);
    expect(byId(host, "notices-more-error")?.getAttribute("role")).toBe("alert");
    expect(byId(host, "notices-more")).not.toBeNull();
  });
});

describe("in Arabic", () => {
  it("writes a notice in Arabic, with its name kept apart", async () => {
    const { host } = await visit({ notices: () => page([notice(1)]) }, "ar");
    const text = rows(host)[0]?.querySelector("p")?.textContent ?? "";
    expect(text).toContain("ينتظر قرارك");
    expect(text).not.toContain("needs your decision");
    expect(text).toContain("Acme Page");
  });
});
