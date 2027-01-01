import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, openApp, settle, uuidWorkspaces } from "../../../test/support/app";
import {
  CHANNEL_THREE,
  detailAnswer,
  detailTarget,
  operation,
  POST_WS,
  postId,
  stubPostApi,
} from "../../../test/support/post-api";

afterEach(closeApp);

// The page is read a day before the times below, save where a row says its time has passed. Closing the app gives the
// real clock back, so each visit sets it again.
async function visit(change: Record<string, unknown>, locale: "en" | "ar" = "en") {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-11-30T09:00:00.000Z");
  stubPostApi({
    workspaces: uuidWorkspaces(),
    postDetail: () => detailAnswer([detailTarget(change)]),
  });
  const { host } = await openApp(`/w/${POST_WS}/posts/${postId(1)}`, locale);
  await settle();
  return host;
}
const text = (host: ParentNode, id: string) =>
  host.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.textContent;
const waiting = {
  published_at: null,
  schedule_state: "scheduled",
  due_at: "2026-12-01T09:00:00.000Z",
  due_tz: "UTC",
  operation: operation({ state: "pending", effect: "none" }),
};
const inState = (state: string, change: Record<string, unknown> = {}, effect = "none") => ({
  published_at: null,
  operation: operation({ state, effect, ...change }),
});

// [case, the target, its word in English, its word in Arabic, a phrase of the line under it]: the one table of what a
// target says for each state, the list rows and the post page alike.
const WORDS: [string, Record<string, unknown>, string, string, string][] = [
  [
    "a draft",
    { published_at: null, schedule_state: "draft", operation: null },
    "Draft",
    "مسودة",
    "Not scheduled yet",
  ],
  ["pending", waiting, "Waiting for its time", "بانتظار موعده", "Goes out"],
  [
    "pending, its time passed",
    { ...waiting, due_at: "2026-11-30T08:00:00.000Z" },
    "Waiting its turn",
    "بانتظار دوره",
    "and is waiting its turn.",
  ],
  [
    "not admitted yet, its time passed",
    { ...waiting, due_at: "2026-11-30T08:00:00.000Z", operation: null },
    "Waiting its turn",
    "بانتظار دوره",
    "It was due",
  ],
  [
    "held for its media, its time passed",
    { ...waiting, due_at: "2026-11-30T08:00:00.000Z", hold_reason: "held_media" },
    "Waiting for its time",
    "بانتظار موعده",
    "Was due",
  ],
  [
    "waiting for approval",
    { ...waiting, schedule_state: "needs_approval", operation: null },
    "Waiting for approval",
    "بانتظار الموافقة",
    "once approved",
  ],
  ["claimed", inState("claimed"), "Getting ready", "جارٍ التحضير", "Preparing to send"],
  [
    "processing",
    inState("processing"),
    "Fixture Network is preparing the media",
    "Fixture Network تجهّز الوسائط",
    "this usually takes a few minutes",
  ],
  ["dispatching", inState("dispatching"), "Sending", "جارٍ الإرسال", "Being sent to Fixture Network"],
  [
    "provider_accepted",
    inState("provider_accepted"),
    "Accepted by Fixture Network, finishing",
    "قبلته Fixture Network وتُنهيه الآن",
    "we are confirming",
  ],
  ["retry_wait", inState("retry_wait"), "Will retry", "ستُعاد المحاولة", "Nothing was posted yet."],
  [
    "paused",
    inState("paused", { reason_code: "quota" }),
    "Paused: quota reached",
    "متوقف مؤقتًا: بلوغ الحصة",
    "We will continue",
  ],
  [
    "blocked_reconnect",
    { ...inState("blocked_reconnect"), channel_id: CHANNEL_THREE },
    "Held: reconnect Acme Blog",
    "محجوز: أعد ربط Acme Blog",
    // No text promises that a late post goes out by itself: what passes its time waits for a person.
    "your answer",
  ],
  [
    "unknown_external_state",
    inState("unknown_external_state", {}, "possible"),
    "Checking whether it was posted",
    "نتحقق مما إذا كان قد نُشر",
    "we have not posted again",
  ],
  [
    "reconciling",
    inState("reconciling", {}, "possible"),
    "Checking Fixture Network now",
    "نراجع Fixture Network الآن",
    "We are reading the channel to confirm",
  ],
  [
    "needs_human",
    inState("needs_human", {}, "possible"),
    "Needs your check",
    "يحتاج إلى تحققك",
    "could not confirm this",
  ],
  [
    "needs_human past due",
    inState("needs_human", { reason_code: "past_due_after_reconnect" }),
    "Nothing was posted; its time passed",
    "لم يُنشر شيء؛ فات موعده",
    "Posting now would be late",
  ],
  [
    "unverified",
    inState("unverified", {}, "possible"),
    "Could not be confirmed",
    "تعذّر التأكد",
    "still blocks new posts",
  ],
  ["published", { operation: operation({ state: "published" }) }, "Published", "نُشر", ""],
  ["failed, nothing sent", inState("failed"), "Failed", "فشل", "Nothing was posted to Acme Page"],
  [
    "failed, a file refused",
    inState("failed", { reason_code: "media_rejected" }),
    "Failed",
    "فشل",
    "Fixture Network did not accept a file of this post, so nothing was posted to Acme Page",
  ],
  [
    "failed, a thread part",
    inState("failed", { part_index: 3 }),
    "Failed",
    "فشل",
    "Parts 1 to 3 are live; part 4 was not posted",
  ],
  ["missed", inState("missed"), "Missed", "فات موعده", "we never send late"],
  [
    "missed, the smaller picture not made",
    inState("missed", { reason_code: "media_copy_failed" }),
    "Missed",
    "فات موعده",
    "A picture could not be made small enough for Acme Page, so nothing was posted",
  ],
  [
    "missed, the network did not accept it",
    inState("missed", { reason_code: "provider_not_accepting" }),
    "Missed",
    "فات موعده",
    "Fixture Network did not accept it before its time passed, so nothing was posted to Acme Page",
  ],
  [
    "failed, publishing stopped each time",
    inState("failed", { reason_code: "worker_stopped" }),
    "Failed",
    "فشل",
    "Nothing was posted. Publishing stopped three times while this post was being prepared. Duplicate it, and change its files if it has any.",
  ],
  [
    "failed, publishing stopped on a thread part",
    inState("failed", { reason_code: "worker_stopped", part_index: 3 }),
    "Failed",
    "فشل",
    "Parts 1 to 3 are live; part 4 was not posted",
  ],
  ["cancelled", inState("cancelled"), "Cancelled", "أُلغي", "cancelled before anything was sent"],
  [
    "replaced",
    inState("superseded_after_unknown_outcome", {}, "possible"),
    "Replaced after an unclear result",
    "استُبدل بعد نتيجة غير واضحة",
    "We no longer look for the first post: look at the channel, and delete one if both are there",
  ],
  [
    "an edit being sent",
    { operation: operation({ kind: "edit", state: "dispatching" }) },
    "Applying your edit",
    "جارٍ تطبيق تعديلك",
    "still show the old text",
  ],
  [
    "an edit that failed",
    { operation: operation({ kind: "edit", state: "failed" }) },
    "Edit not applied",
    "لم يُطبَّق التعديل",
    "earlier text",
  ],
  [
    "a removal under way",
    { presence: "removal_pending", operation: operation({ kind: "delete", state: "dispatching" }) },
    "Removing from Fixture Network",
    "جارٍ الحذف من Fixture Network",
    "We are confirming",
  ],
  [
    "a removal not confirmed",
    { presence: "removal_unknown", operation: operation({ kind: "delete", state: "needs_human" }) },
    "We could not confirm it was removed",
    "لم نتأكد من الحذف",
    "Open Fixture Network",
  ],
];

describe("a post that waits for approval", () => {
  it("is in review, never scheduled, in both languages", async () => {
    const change = { ...waiting, schedule_state: "needs_approval", operation: null };
    const english = await visit(change);
    expect(text(english, "post-headline")).toBe("In review");
    expect(english.textContent).not.toContain("Scheduled");
    closeApp();
    const arabic = await visit(change, "ar");
    expect(text(arabic, "post-headline")).not.toBe("");
    expect(text(arabic, "post-headline")).not.toBe(text(english, "post-headline"));
  });
});

describe("why a post did not go out, in Arabic", () => {
  it.each([
    [
      "missed",
      "provider_not_accepting",
      "لم تستقبل منصة Fixture Network المنشور قبل انتهاء مهلته، فلم يُنشر على Acme Page",
    ],
    [
      "failed",
      "worker_stopped",
      "لم يُنشر شيء. توقّف النشر ثلاث مرات أثناء تجهيز هذا المنشور. انسخه، وغيّر ملفاته إن وُجدت.",
    ],
  ])("says for a %s post with %s", async (state, reason_code, words) => {
    const arabic = await visit(inState(state, { reason_code }), "ar");
    expect(text(arabic, "target-meaning")?.replace(/[⁦-⁩]/g, "")).toBe(words);
  });
});

describe("the line under the headline of a missed post", () => {
  it.each([
    [
      "the network refused it until its time passed",
      "provider_not_accepting",
      "The network did not accept it before its time passed",
    ],
    ["it was not tried in time", null, "Its time passed and we never send late"],
  ])("says that %s", async (_why, reason_code, words) => {
    const english = await visit(inState("missed", { reason_code }));
    expect(text(english, "post-meaning")).toBe(words);
  });
});

// It may still end missed, and nothing may be running to send it, so the line promises no sending.
describe("a post whose time passed and that waits its turn", () => {
  const change = { ...waiting, due_at: "2026-11-30T08:00:00.000Z" };
  it.each([
    ["en", /^It was due .+ and is waiting its turn\.$/],
    ["ar", /^كان موعده .+، وهو بانتظار دوره\.$/],
  ] as const)("says only that it waits, in %s", async (locale, words) => {
    const host = await visit(change, locale);
    expect(text(host, "target-meaning")?.replace(/[⁦-⁩]/g, "")).toMatch(words);
  });
});

// "Duplicate it" is for a post that never went out; after a removal or an edit it would post a second time.
describe("a removal or an edit that publishing stopped on", () => {
  it.each(["delete", "edit"])("keeps the words of a failed %s and never says to duplicate", async (kind) => {
    const failed = (reason_code: string | null) => ({
      operation: operation({ kind, state: "failed", effect: "none", reason_code }),
    });
    const before = await visit(failed(null));
    const words = [text(before, "target-word"), text(before, "target-meaning")];
    closeApp();
    const after = await visit(failed("worker_stopped"));
    expect([text(after, "target-word"), text(after, "target-meaning")]).toEqual(words);
    expect(text(after, "target-meaning")).not.toMatch(/duplicate/i);
  });
});

describe("the word and meaning of each target", () => {
  it.each(WORDS)("%s", async (_name, change, en, ar, meaning) => {
    const english = await visit(change);
    expect(text(english, "target-word")).toContain(en);
    expect(text(english, "target-meaning")).toContain(meaning);
    closeApp();
    const arabic = await visit(change, "ar");
    expect(text(arabic, "target-word")).toContain(ar);
  });
});
