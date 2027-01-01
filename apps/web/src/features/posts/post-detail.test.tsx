import { OPERATION_STATES, type OperationState } from "@shoutory/core/ledger/states";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  mediaRow,
  openApp,
  refusal,
  settle,
  uuidWorkspaces,
} from "../../../test/support/app";
import {
  CHANNEL_ONE,
  CHANNEL_TWO,
  detailAnswer,
  detailTarget,
  operation,
  POST_WS,
  type PostApi,
  postId,
  stubPostApi,
  variantId,
} from "../../../test/support/post-api";

afterEach(closeApp);

const PATH = `/w/${POST_WS}/posts/${postId(1)}`;

async function visit(api: PostApi = {}, locale: "en" | "ar" = "en") {
  const stub = stubPostApi({ workspaces: uuidWorkspaces(), ...api });
  const opened = await openApp(PATH, locale);
  await settle();
  return { stub, ...opened };
}
const showing = (...targets: unknown[]): PostApi => ({ postDetail: () => detailAnswer(targets) });
const byId = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (host: ParentNode, id: string) => [
  ...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const text = (host: ParentNode, id: string) => byId(host, id)?.textContent;
describe("sharing a post's preview", () => {
  it.each([
    ["share.manage", true],
    ["settings.manage", false],
  ])("is offered by share.manage: %s", async (permission, offered) => {
    const { host } = await visit({
      ...showing(detailTarget()),
      workspaces: uuidWorkspaces("viewer", { role_name: "Custom", permissions: ["posts.view", permission] }),
    });
    const labels = [...host.querySelectorAll("button")].map((one) => one.textContent);
    expect(labels.includes("Share preview")).toBe(offered);
  });
});

describe("a post a person said went out", () => {
  // The kept time is when they said so, and without an id nothing can be sent to change the post.
  it("says when it was confirmed and why nothing can change it, and claims no time of publishing", async () => {
    const { host } = await visit(
      showing(detailTarget({ confirmed_by_person: true, no_remote_id: true, actions: ["duplicate"] })),
    );
    expect(host.textContent).toContain("Confirmed as published");
    expect(host.textContent).not.toMatch(/(?<!Confirmed as )Published \D*\d{4}/);
    expect(text(host, "target-no-id")).toContain("cannot be edited or deleted from here");
  });
});

const waiting = {
  published_at: null,
  schedule_state: "scheduled",
  due_at: "2026-12-01T09:00:00.000Z",
  due_tz: "UTC",
  operation: operation({ state: "pending", effect: "none" }),
};
const target = (n: number, change: Record<string, unknown> = {}) =>
  detailTarget({ variant_id: variantId(n), ...change });
const inState = (state: string, change: Record<string, unknown> = {}, effect = "none") => ({
  published_at: null,
  operation: operation({ state, effect, ...change }),
});

const live = (n: number) => target(n);
const sending = (n: number) => target(n, inState("dispatching"));
const check = (n: number) => target(n, inState("needs_human", {}, "possible"));
const failed = (n: number) => target(n, inState("failed"));

const MEDIUM = "0190a000-0000-7000-8000-000000000901";
const FILES = "Files from the current draft";
const withFile = (alt_text: string | null, change: Record<string, unknown> = {}): PostApi => ({
  postDetail: () =>
    detailAnswer([target(1, change)], {
      variants: [
        {
          id: variantId(1),
          channel_id: CHANNEL_ONE,
          locale: "en",
          post_type: "image",
          text: "Hello from the post",
          parts: [],
          settings: {},
          media: [{ position: 0, media_id: MEDIUM, alt_text, crop: null }],
        },
      ],
    }),
});
const picture = (host: ParentNode) => byId(host, "post-target")?.querySelector("img");

describe("a post's files", () => {
  it("shows each channel's pictures under its text, with their alt text", async () => {
    const { host } = await visit(withFile("a chart"));
    expect(picture(host)?.getAttribute("alt")).toBe("a chart");
    expect(picture(host)?.getAttribute("src")).toContain(`/media/${MEDIUM}/derivatives/thumb`);
    expect(host.textContent).not.toContain(FILES);
  });

  it("says the files are those of the draft where the post changed after it was sent", async () => {
    const { host } = await visit(withFile("a chart", { sent: { text: "Older words", settings: {} } }));
    expect(byId(host, "post-target")?.textContent).toContain(FILES);
  });
});

const video = (host: ParentNode) => byId(host, "post-target")?.querySelector("video");
const fails = (element: Element | null | undefined) =>
  act(() => {
    element?.dispatchEvent(new Event("error"));
  });
const words = (host: ParentNode) => byId(host, "post-target")?.textContent?.replace(/[⁦-⁩]/g, "") ?? "";
const GONE = "A picture or video of a post is no longer available.";
// What the server says of the file itself; a file it does not know is one that is gone.
const known =
  (change: Record<string, unknown> = {}) =>
  () =>
    json({ data: { ...mediaRow({ id: MEDIUM, ...change }), post_count: 1 } });
const clip = { mime: "video/mp4", derivatives: { stripped: "ready" } };

describe("a post's video and a file that cannot be shown", () => {
  it.each([
    ["the alt text", "a chart", known(), "a chart"],
    ["that it cannot be shown here", null, known(), "This picture or video cannot be shown here."],
    ["that it is gone, where the server says so", null, () => refusal("not_found", 404), GONE],
  ])("says %s only where neither picture nor video loads", async (_what, alt, medium, said) => {
    const { host } = await visit({ ...withFile(alt), medium });
    await fails(picture(host));
    expect(video(host)?.getAttribute("src")).toContain(`/media/${MEDIUM}/derivatives/stripped`);
    await fails(video(host));
    expect([picture(host), video(host)]).toEqual([null, null]);
    expect(words(host)).toContain(said);
  });

  it.each([
    ["its alt text", "a clip", "a clip"],
    ["the word Video, with no alt text", null, "Video"],
  ])("shows a video where there is no still picture, named by %s", async (_what, alt, name) => {
    const { host } = await visit({ ...withFile(alt), medium: known(clip) });
    await fails(picture(host));
    const shown = video(host);
    expect([
      shown?.getAttribute("src"),
      shown?.getAttribute("preload"),
      shown?.hasAttribute("controls"),
      shown?.hasAttribute("playsinline"),
      shown?.getAttribute("aria-label"),
    ]).toEqual([
      `/api/v1/workspaces/${POST_WS}/media/${MEDIUM}/derivatives/stripped#t=0.1`,
      "metadata",
      true,
      true,
      name,
    ]);
    // Whole, never cut to the square of the box.
    expect([shown?.classList.contains("object-contain"), shown?.classList.contains("object-cover")]).toEqual([
      true,
      false,
    ]);
    expect(words(host)).not.toContain("no longer available");
  });
});

describe("when the post page asks the server about a file", () => {
  it("asks the server about no file where every picture loads", async () => {
    const medium = vi.fn(known());
    const { host } = await visit({ ...withFile("a chart"), medium });
    expect(picture(host)).not.toBeNull();
    expect(medium).not.toHaveBeenCalled();
  });

  it("tries a file again once it is ready, and shows its video without a reload", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let reads = 0;
    const preparing = known({ ...clip, state: "processing", derivatives: {} });
    const medium = () => (++reads === 1 ? preparing() : known(clip)());
    const { host } = await visit({ ...withFile(null), medium });
    await fails(picture(host));
    await fails(video(host));
    expect(words(host)).toContain("Processing");
    await tick(3000);
    await fails(picture(host));
    expect(video(host)?.getAttribute("src")).toContain(`/media/${MEDIUM}/derivatives/stripped`);
  });

  it("says the state of a file still being prepared, not that it is gone", async () => {
    const medium = known({ ...clip, state: "processing", derivatives: {} });
    const { host } = await visit({ ...withFile(null), medium });
    await fails(picture(host));
    await fails(video(host));
    expect(words(host)).toContain("Processing");
    expect(words(host)).not.toContain("no longer available");
  });
});

describe("a refused send", () => {
  const attempt = (http_status: number | null) => ({
    attempt_no: 1,
    step: "commit",
    effect: "none",
    http_status,
    error_class: "permanent",
    started_at: "2026-11-27T10:00:00.000Z",
    finished_at: "2026-11-27T10:00:01.000Z",
  });
  const refused = (reason_code: string, status: number | null = 422) =>
    showing(target(1, { ...inState("failed", { reason_code }), attempts: [attempt(status)] }));
  const row = (host: ParentNode) => byId(host, "post-target")?.textContent?.replace(/[⁦-⁩]/g, "") ?? "";

  it.each([
    ["media_rejected", "Open the post to see what was posted, then change the file."],
    ["send_refused", "Open the post and change it for this channel."],
    ["worker_stopped", "Duplicate it, and change its files if it has any."],
  ])("gives the next step of %s once, and what the network answered", async (reason, step) => {
    const { host } = await visit(refused(reason));
    expect(row(host).split(step)).toHaveLength(2);
    expect(text(host, "target-answered")).toMatch(/answered .*422.*\./);
  });

  it("names no answer where the last attempt holds no status", async () => {
    const { host } = await visit(refused("send_refused", null));
    expect(byId(host, "target-answered")).toBeNull();
  });
});

describe("a video the network will not take from the account now", () => {
  const paused = (change: Record<string, unknown>) =>
    showing(target(1, { ...inState("paused", { reason_code: "provider_cooldown" }), ...change }));

  it.each(["en", "ar"] as const)("says what the person can check (%s)", async (locale) => {
    const { host } = await visit(paused({ video_refused: true }), locale);
    const advice = text(host, "target-video-refused") ?? "";
    expect(advice).toMatch(
      locale === "en"
        ? /email address.*confirmed.*today's video limit/
        : /بريده الإلكتروني.*مؤكد.*حد الفيديو/,
    );
  });

  it("says nothing of it for any other wait", async () => {
    const { host } = await visit(paused({}));
    expect(byId(host, "target-video-refused")).toBeNull();
  });
});

describe("a thread with only its first part out", () => {
  it("says how many parts went and never reads Published", async () => {
    const parts = [
      { part_index: 0, state: "published" },
      { part_index: 1, state: "pending" },
    ];
    const { host } = await visit(showing(target(1, { schedule_state: "in_progress", parts })));
    expect(text(host, "target-parts")).toContain("1 of 2");
    expect(text(host, "target-word")).not.toBe("Published");
  });
});

// A person told a part is still to go may post it by hand, so only a part that surely did not leave says that.
const PART_WORDS: Record<OperationState, string> = {
  pending: "still to go",
  claimed: "still to go",
  processing: "still to go",
  retry_wait: "still to go",
  paused: "still to go",
  blocked_reconnect: "still to go",
  dispatching: "being sent",
  provider_accepted: "being sent",
  unknown_external_state: "we could not confirm it was sent",
  reconciling: "we could not confirm it was sent",
  needs_human: "we could not confirm it was sent",
  unverified: "we could not confirm it was sent",
  superseded_after_unknown_outcome: "we could not confirm it was sent",
  published: "sent",
  failed: "not sent",
  cancelled: "not sent",
  missed: "not sent",
};

describe("what each part of a thread says", () => {
  it("has its own words for every state an operation can be in", async () => {
    const parts = OPERATION_STATES.map((state, part_index) => ({ part_index, state }));
    const { host } = await visit(showing(target(1, { schedule_state: "in_progress", parts })));
    const lines = [...(byId(host, "target-parts")?.querySelectorAll("li") ?? [])];
    expect(lines.map((line) => line.textContent)).toEqual(
      OPERATION_STATES.map((state, at) => `Part ${at + 1}: ${PART_WORDS[state]}`),
    );
  });
});

describe("the labels and campaign of the post", () => {
  it("shows the post's labels and campaign beside its targets, and an editor's controls to change them", async () => {
    const labelled = {
      postDetail: () =>
        detailAnswer([live(1)], {
          labels: [{ id: "l1", name: "Promo", colour: "red" }],
          campaign: { id: "c1", name: "Launch", colour: "teal", archived: false },
        }),
    };
    const { host } = await visit(labelled);
    expect(all(byId(host, "post-filing") as HTMLElement, "label-chip")).toHaveLength(1);
    expect(byId(host, "filing-edit-labels")).not.toBeNull();
    expect(byId(host, "filing-campaign")).not.toBeNull();
  });

  it("still shows a post whose answer carries no labels, as one with none", async () => {
    const { host } = await visit(showing(live(1)));
    expect(byId(host, "filing-empty")).not.toBeNull();
  });
});

describe("the headline", () => {
  it.each<[string, unknown[], string, string]>([
    ["one live target", [live(1)], "Published", "1 of 1 published"],
    ["four live targets", [1, 2, 3, 4].map(live), "Published", "4 of 4 published"],
    ["a target needing a check", [live(1), check(2)], "Needs attention", "1 of 2 published"],
    ["a target still sending", [live(1), sending(2)], "Publishing", "1 of 2 published"],
    ["a target still waiting", [live(1), target(2, waiting)], "Scheduled", "1 of 2 published"],
    ["one failed", [live(1), live(2), live(3), failed(4)], "Partly published", "3 of 4 published"],
    ["every one failed", [failed(1), failed(2)], "Failed", "0 of 2 published"],
    ["every one missed", [target(1, inState("missed"))], "Missed", "0 of 1 published"],
  ])("with %s reads %s and %s", async (_name, targets, headline, summary) => {
    const { host } = await visit(showing(...targets));
    expect(text(host, "post-headline")).toBe(headline);
    expect(text(host, "post-summary")).toContain(summary);
  });

  it("is never Published while a target was delivered as a draft, and counts it as not live", async () => {
    const draft = target(2, {
      operation: operation({ state: "published" }),
      evidence: [
        {
          kind: "accepted",
          level: "receipt",
          outcome_kind: "draft_delivered",
          permalink: null,
          observed_at: "2026-11-27T10:00:00.000Z",
        },
      ],
    });
    const { host } = await visit(showing(live(1), draft));
    expect(text(host, "post-headline")).toBe("Published, 1 not live");
    expect(text(host, "post-summary")).toContain("1 of 2 published, 1 not live");
  });

  it("shows the number in Arabic with the same words", async () => {
    const { host } = await visit(showing(live(1), failed(2)), "ar");
    expect(text(host, "post-headline")).toBe("نُشر جزئيًا");
    expect(text(host, "post-summary")).toContain("نُشر 1 من 2");
  });
});

const unsent = {
  published_at: null,
  schedule_state: "needs_approval",
  due_at: "2026-12-01T09:00:00.000Z",
  due_tz: "UTC",
  operation: null,
};
const REQUEST = "request-1";
const noticed = (status: string, kind: string, note: Record<string, unknown> | null): PostApi => ({
  postDetail: () =>
    detailAnswer([target(1, unsent)], {
      status,
      approval_notice: { kind, request_id: REQUEST, note },
    }),
});
const note = (name: string | null, former_member = false) => ({
  comment: "Please shorten it",
  name,
  former_member,
  via: null,
});

describe("a post sent back by a reviewer", () => {
  it.each([
    ["changes asked for", "changes_requested", note("Sara"), "Changes requested", /Sara.* asked for changes/],
    ["rejected", "rejected", note("Sara"), "Rejected", /Sara.* rejected it/],
    [
      "by someone who left",
      "changes_requested",
      note(null, true),
      "Changes requested",
      /former member asked/,
    ],
    ["by an unnamed client", "rejected", note(null), "Rejected", /Client rejected it/],
    [
      "through an app",
      "rejected",
      { ...note("Sara"), via: "Claude" },
      "Rejected",
      /Sara.* \(through .*Claude.*\) rejected it/,
    ],
  ])("%s", async (_title, kind, said, word, sentence) => {
    const { host } = await visit(noticed("changes_requested", kind, said));
    expect(text(host, "post-headline")).toBe(word);
    expect(text(host, "post-note")).toMatch(sentence);
    expect(text(host, "post-note")).toContain("Please shorten it");
    const link = byId(host, "post-note")?.querySelector("a");
    expect(link?.getAttribute("href")).toBe(`/w/${POST_WS}/approvals/${REQUEST}`);
  });
});

const held = (n: number, change: Record<string, unknown> = {}) =>
  target(n, {
    ...unsent,
    due_at: "2099-12-01T09:00:00.000Z",
    local_due: "2099-12-01T09:00",
    actions: ["edit", "schedule"],
    ...change,
  });
const nobodyCan = (targets: unknown[], permissions = ["posts.view", "posts.edit"]): PostApi => ({
  postDetail: () =>
    detailAnswer(targets, {
      status: "in_review",
      approval_notice: { kind: "no_approver", request_id: REQUEST, note: null },
    }),
  workspaces: uuidWorkspaces("editor", { role_name: "Custom", permissions }),
});

describe("a change to a published post that nobody may approve", () => {
  it("is said on the post in words of its own, which never say that it will not go out", async () => {
    const { host } = await visit({
      postDetail: () =>
        detailAnswer([live(1)], {
          status: "published",
          approval_notice: { kind: "no_approver", request_id: REQUEST, note: null },
        }),
    });
    expect(text(host, "post-headline")).toBe("Published");
    expect(text(host, "post-note")).toContain("Nobody can approve");
    expect(byId(host, "post-note")?.querySelector("a")?.getAttribute("href")).toBe(
      `/w/${POST_WS}/approvals/${REQUEST}`,
    );
    expect(host.textContent).not.toContain("will not go out");
  });
});

describe("a post nobody can approve", () => {
  it("says it will not go out, never that it goes out once approved", async () => {
    const { host } = await visit(nobodyCan([held(1)]));
    expect(text(host, "post-headline")).toBe("Nobody can approve this post");
    expect(text(host, "post-meaning")).toMatch(/^It will not go out\./);
    expect(text(host, "target-meaning")).toBe("Will not go out: nobody can approve it");
    expect(host.textContent).not.toContain("once approved");
  });

  it.each([
    ["with settings.manage", ["posts.view", "settings.manage"], true],
    ["without it", ["posts.view", "posts.edit"], false],
  ])("links to the approval policy %s: %j", async (_title, permissions, linked) => {
    const { host } = await visit(nobodyCan([held(1)], permissions));
    const link = host.querySelector(`a[href="/w/${POST_WS}/settings/approval-policy"]`);
    expect(link !== null).toBe(linked);
  });

  it("sends the waiting channels again in one call at their stored time and shows a refusal", async () => {
    const { stub, host } = await visit({
      ...nobodyCan([held(1), held(2)]),
      schedule: () => refusal("conflict", 409, { reason: "no_eligible_approver" }),
    });
    await act(async () => byId(host, "action-send-again")?.click());
    await settle();
    const [call] = stub.mock.calls.filter(([url]) => String(url).endsWith("/schedule"));
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      local_due: "2099-12-01T09:00",
      due_tz: "UTC",
      variant_ids: [variantId(1), variantId(2)],
    });
    expect(byId(host, "post-refusal")).not.toBeNull();
  });
});

describe("asking again for the approval nobody could give", () => {
  it("moves the focus to the headline once the channels are sent again", async () => {
    let sent = false;
    const stuck = nobodyCan([held(1)]);
    const { host } = await visit({
      ...stuck,
      postDetail: () =>
        (sent ? detailAnswer([held(1)], { status: "in_review" }) : stuck.postDetail?.()) as Response,
      schedule: () => {
        sent = true;
        return new Response(JSON.stringify({ data: {} }), {
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const again = byId(host, "action-send-again") as HTMLElement;
    again.focus();
    await act(async () => again.click());
    await settle();
    expect(byId(host, "action-send-again")).toBeNull();
    expect(document.activeElement).toBe(byId(host, "post-headline"));
  });

  it.each([
    ["their times differ", [held(1), held(2, { local_due: "2099-12-02T09:00" })]],
    ["the stored time has passed", [held(1, { due_at: "2020-01-01T09:00:00.000Z" })]],
  ])("opens the composer when %s", async (_title, targets) => {
    const { host } = await visit(nobodyCan(targets));
    const again = byId(host, "action-send-again");
    expect(again?.textContent).toBe("Send for approval again");
    expect(again?.getAttribute("href")).toBe(`/w/${POST_WS}/posts/${postId(1)}/edit`);
  });
});

describe("a change not sent yet", () => {
  const sent = { text: "What was scheduled", settings: {} };
  it.each([
    ["edited", { ...waiting, unscheduled_change: true, sent }, true],
    ["published", { unscheduled_change: false, sent }, false],
  ])("shows the text that goes out on an %s channel", async (_title, change, marked) => {
    const { host } = await visit(showing(target(1, change)));
    expect(text(host, "target-text")).toContain("What was scheduled");
    expect(byId(host, "unscheduled-mark") !== null).toBe(marked);
    expect(byId(host, "target-newer-text") !== null).toBe(marked);
  });

  it("comments on the words shown when only the files or settings changed", async () => {
    const same = { text: "Hello from the post", settings: {} };
    const { host } = await visit(showing(target(1, { ...waiting, unscheduled_change: true, sent: same })));
    expect(byId(host, "target-newer-text")).toBeNull();
    const words = byId(host, "target-text") as HTMLElement;
    const range = document.createRange();
    range.selectNodeContents(words);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    await click(byId(host, "comment-on-selection") as HTMLElement);
    await settle();
    expect(byId(document, "comment-pick-note")).toBeNull();
    expect(byId(document, "comment-quote")?.textContent).toContain("Hello from the post");
    window.getSelection()?.removeAllRanges();
  });
});

describe("the media hold", () => {
  it("says a target is waiting for its media, in both languages", async () => {
    const held = target(1, { ...waiting, schedule_state: "scheduled", hold_reason: "held_media" });
    const english = await visit(showing(held));
    expect(text(english.host, "target-hold")).toContain("Waiting for its media");
    closeApp();
    const arabic = await visit(showing(held), "ar");
    expect(text(arabic.host, "target-hold")).toContain("بانتظار الوسائط");
  });

  it("says a picture of a scheduled target could not be prepared, in both languages", async () => {
    const lost = target(1, { ...waiting, schedule_state: "scheduled", copy_failed: true });
    const english = await visit(showing(lost));
    expect(text(english.host, "target-copy-failed")).toContain("Change the picture");
    closeApp();
    const arabic = await visit(showing(lost), "ar");
    expect(text(arabic.host, "target-copy-failed")).toContain("غيّر الصورة");
  });

  it("shows the Queue paused hold of a variant in a paused queue, in both languages", async () => {
    const held = target(1, { ...waiting, schedule_state: "scheduled", hold_reason: "held_queue_paused" });
    const english = await visit(showing(held));
    expect(text(english.host, "target-hold")).toContain("Queue paused");
    closeApp();
    const arabic = await visit(showing(held), "ar");
    expect(text(arabic.host, "target-hold")).toContain("القائمة متوقفة مؤقتًا");
  });

  it("shows the over-the-limit hold of an agent's post, in both languages", async () => {
    const held = target(1, { ...waiting, schedule_state: "needs_approval", hold_reason: "over_budget" });
    const english = await visit(showing(held));
    expect(text(english.host, "target-hold")).toContain("Over the daily limit");
    closeApp();
    const arabic = await visit(showing(held), "ar");
    expect(text(arabic.host, "target-hold")).toContain("تجاوز الحد اليومي");
  });

  it("says nothing when the answer has no hold reason", async () => {
    const { host } = await visit(showing(target(1, waiting)));
    expect(byId(host, "target-hold")).toBeNull();
  });
});

const evidence = (level: string, change: Record<string, unknown> = {}) => ({
  kind: "verified",
  level,
  outcome_kind: "post",
  permalink: null,
  observed_at: "2026-11-27T10:00:00.000Z",
  ...change,
});

describe("the first confirmed post", () => {
  it("shows the confirmed state, with its own test id, only on the post that holds the first confirmation", async () => {
    const answered = (first: boolean) => ({
      postDetail: () =>
        detailAnswer([target(1, { evidence: [evidence("read_back")] })], { first_confirmed: first }),
    });
    const first = await visit(answered(true));
    expect(text(first.host, "first-post-confirmed")).toContain("confirmed");
    await closeApp();
    const later = await visit(answered(false));
    expect(byId(later.host, "first-post-confirmed")).toBeNull();
  });

  it("is announced: the card sits in a status region that already exists while the post waits to confirm", async () => {
    const waiting = await visit({
      postDetail: () => detailAnswer([target(1, { confirming: true })], { first_confirmed: false }),
    });
    const region = waiting.host.querySelector('[data-testid="first-post-region"]');
    expect(region?.getAttribute("role")).toBe("status");
    expect(region?.textContent).toBe("");
    await closeApp();
    const done = await visit({
      postDetail: () =>
        detailAnswer([target(1, { evidence: [evidence("read_back")] })], { first_confirmed: true }),
    });
    expect(
      done.host.querySelector('[data-testid="first-post-region"] [data-testid="first-post-confirmed"]'),
    ).not.toBeNull();
  });
});

describe("evidence and attempts", () => {
  it.each<[string, unknown[], Record<string, unknown>, string]>([
    ["a receipt", [evidence("receipt")], {}, "Sent, Fixture Network accepted it"],
    [
      "a receipt waiting for its read",
      [evidence("receipt")],
      { confirming: true },
      "Sent, waiting to confirm",
    ],
    [
      "a receipt whose read has ended",
      [evidence("receipt")],
      { confirming: false },
      "Sent, Fixture Network accepted it",
    ],
    ["a receipt whose provider cannot be read", [evidence("receipt")], { confirms: false }, "Sent"],
    ["a read back", [evidence("read_back")], {}, "Confirmed"],
    ["a read back still marked confirming", [evidence("read_back")], { confirming: true }, "Confirmed"],
    ["a person", [evidence("human", { kind: "human_confirmed" })], {}, "Confirmed by you"],
    [
      "a read back, then a newer receipt: the stronger one stays",
      [evidence("receipt", { observed_at: "2026-11-27T12:00:00.000Z" }), evidence("read_back")],
      {},
      "Confirmed",
    ],
    [
      "a person's word, then a newer receipt: the receipt is stronger",
      [evidence("receipt", { observed_at: "2026-11-27T12:00:00.000Z" }), evidence("human")],
      {},
      "Sent, Fixture Network accepted it",
    ],
  ])("the evidence line for %s", async (_name, list, change, line) => {
    const { host } = await visit(showing(target(1, { evidence: list, ...change })));
    expect(text(host, "target-evidence")).toBe(line);
  });

  it("shows no evidence line and no attempts when the answer carries neither", async () => {
    const { host } = await visit(showing(target(1)));
    expect(byId(host, "target-evidence")).toBeNull();
    expect(byId(host, "target-attempts")).toBeNull();
  });

  it("shows the attempts of an owner's answer, newest first", async () => {
    const attempts = [3, 2, 1].map((n) => ({
      attempt_no: n,
      step: "commit",
      effect: n === 3 ? "confirmed" : "none",
      http_status: n === 3 ? 200 : 503,
      error_class: n === 3 ? null : "unavailable",
      started_at: "2026-11-27T10:00:00.000Z",
      finished_at: "2026-11-27T10:00:05.000Z",
    }));
    const { host } = await visit(showing(target(1, { evidence: [], attempts })));
    const rows = all(host, "attempt");
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain("Attempt 3");
    expect(rows[1]?.textContent).toContain("503");
  });
});

describe("the link to the post", () => {
  const withLink = (permalink: string) =>
    showing(target(1, { evidence: [evidence("receipt", { permalink })] }));

  it("links an https address with rel and a new tab, the address escaped", async () => {
    const { host } = await visit(withLink('https://example.test/p?a=1&b="<i>x</i>"'));
    const link = byId(host, "target-link") as HTMLAnchorElement;
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("href")).toMatch(/^https:\/\/example\.test\/p\?a=1&b=/);
    expect(host.querySelector("i")).toBeNull();
  });

  it.each([
    ["javascript:alert(1)"],
    ["data:text/html,<b>x</b>"],
    ["ftp://example.test/x"],
    ["not an address"],
  ])("shows %s as plain text, never as a link", async (permalink) => {
    const { host } = await visit(withLink(permalink));
    const shown = byId(host, "target-link");
    expect(shown?.tagName).not.toBe("A");
    expect(shown?.textContent).toContain(permalink);
    expect(host.querySelector('a[href^="javascript"], a[href^="data"], a[href^="ftp"]')).toBeNull();
  });
});

describe("the settings", () => {
  it("shows every key and value, defaults included, in each kind of value", async () => {
    const settings = {
      visibility: "public",
      reply_limit: 3,
      sensitive: true,
      spoiler_text: null,
      tags: ["a", "b"],
    };
    const { host } = await visit(showing(target(1, { settings })));
    const shown = byId(host, "target-settings")?.textContent ?? "";
    for (const part of ["Everyone", "3", "Yes", "Not set"]) expect(shown).toContain(part);
    expect(shown).toContain('["a","b"]');
  });

  it("says when a channel has no settings", async () => {
    const { host } = await visit(showing(target(1, { settings: {} })));
    expect(text(host, "target-settings")).toContain("No settings");
  });
});

const CANARY = 'web-canary"v\\1/a b+c=d';
const SPELLINGS = [
  CANARY,
  encodeURIComponent(CANARY),
  Buffer.from(CANARY).toString("hex"),
  Buffer.from(CANARY).toString("base64"),
  JSON.stringify(CANARY).slice(1, -1),
];

describe("what never reaches the screen", () => {
  it.each(
    SPELLINGS.map((spelling, n) => [
      ["raw", "percent-encoded", "hex", "base64", "JSON-escaped"][n],
      spelling,
    ]),
  )("a provider's words and a token are not shown, %s", async (_form, spelling) => {
    const planted = { error_body: CANARY, access_token: CANARY, provider_message: CANARY };
    const row = target(1, {
      ...planted,
      operation: operation({ state: "failed", effect: "none", reason_code: CANARY, ...planted }),
      evidence: [evidence("receipt", planted)],
      attempts: [
        {
          attempt_no: 1,
          step: "commit",
          effect: "none",
          http_status: 500,
          error_class: "unavailable",
          started_at: "2026-11-27T10:00:00.000Z",
          finished_at: null,
          ...planted,
        },
      ],
    });
    const { host } = await visit(showing(row));
    expect(host.innerHTML).not.toContain(spelling);
    expect(host.textContent).not.toContain(spelling);
  });
});

describe("reading the post", () => {
  it("a slow first read shows a placeholder after 300 ms, not before", async () => {
    const { host } = await visit({ postDetail: () => new Promise<Response>(() => undefined) });
    const blocks = '[role="status"][aria-busy="true"] [aria-hidden="true"]';
    expect(host.querySelector(blocks)).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 350));
    await settle();
    expect(host.querySelector(blocks)).not.toBeNull();
  });

  it("a failed read shows the panel with its request id and reads again on Try again", async () => {
    let failing = true;
    const { host } = await visit({
      postDetail: () => (failing ? refusal("internal_error", 500) : detailAnswer([target(1)])),
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("We could not load this post");
    expect(host.textContent).toContain("req-42");
    failing = false;
    act(() => byId(host, "post-retry")?.click());
    await settle();
    expect(byId(host, "post-headline")).not.toBeNull();
  });

  it("a post that is not there shows the not-found page", async () => {
    const { host } = await visit({ postDetail: () => refusal("not_found", 404) });
    expect(byId(host, "not-found")).not.toBeNull();
  });

  it("shows the language of each target beside its channel", async () => {
    const { host } = await visit(showing(target(1, { locale: "en" }), target(2, { locale: "ar" })));
    const tags = all(host, "target-locale").map((one) => one.textContent);
    expect(tags).toEqual(["en", "ar"]);
  });

  it("names the channel and the platform of each target, never an id", async () => {
    const { host } = await visit(showing(target(1), target(2, { channel_id: CHANNEL_TWO })));
    const rows = all(host, "post-target").map((one) => one.textContent ?? "");
    expect(rows[0]).toContain("Acme Page");
    expect(rows[1]).toContain("Acme Shop");
    expect(host.textContent).not.toContain(CHANNEL_ONE);
  });
});

const detailCalls = (stub: ReturnType<typeof stubPostApi>) =>
  stub.mock.calls.filter(([url, init]) => url.endsWith(postId(1)) && (init?.method ?? "GET") === "GET");

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const dueIn = (seconds: number) => ({
  published_at: null,
  schedule_state: "scheduled",
  operation: null,
  due_at: new Date(Date.now() + seconds * 1000).toISOString(),
  due_tz: "UTC",
});

describe("how often the post is read again", () => {
  it("reads every 5 seconds while a target is sending, then every 60 seconds once it is finished", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let reads = 0;
    const { stub } = await visit({
      postDetail: () => detailAnswer([++reads < 3 ? target(1, inState("dispatching")) : target(1)]),
    });
    expect(detailCalls(stub)).toHaveLength(1);
    await tick(4900);
    expect(detailCalls(stub)).toHaveLength(1);
    await tick(200);
    expect(detailCalls(stub)).toHaveLength(2);
    await tick(5000);
    expect(detailCalls(stub)).toHaveLength(3);
    await tick(30000);
    expect(detailCalls(stub)).toHaveLength(3);
    await tick(30000);
    expect(detailCalls(stub)).toHaveLength(4);
  });

  it.each<[string, Record<string, unknown>]>([
    ["published", {}],
    ["failed", inState("failed")],
    ["cancelled", inState("cancelled")],
    ["missed", inState("missed")],
    ["replaced", inState("superseded_after_unknown_outcome")],
    ["a draft", { published_at: null, schedule_state: "draft", operation: null }],
    ["scheduled for later", dueIn(3600)],
    ["needing a check", inState("needs_human", {}, "possible")],
    ["not confirmed", inState("unverified", {}, "possible")],
    ["held", inState("blocked_reconnect")],
    ["paused", inState("paused")],
  ])("reads only every 60 seconds when the target is %s", async (_name, change) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stub } = await visit(showing(target(1, change)));
    await tick(30000);
    expect(detailCalls(stub)).toHaveLength(1);
    await tick(31000);
    expect(detailCalls(stub)).toHaveLength(2);
  });
});

describe("when the post is read every 5 seconds", () => {
  it.each<[string, Record<string, unknown>]>([
    ["waiting to be sent", waiting],
    ["claimed", inState("claimed")],
    ["due in half a minute", dueIn(30)],
    ["already due and not yet taken", dueIn(-5)],
    [
      "being removed",
      { presence: "removal_pending", operation: operation({ kind: "delete", state: "published" }) },
    ],
  ])("reads every 5 seconds while the target is %s", async (_name, change) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { stub } = await visit(showing(target(1, change)));
    await tick(5100);
    await tick(5100);
    expect(detailCalls(stub)).toHaveLength(3);
  });
});

describe("when polling waits", () => {
  it("does not poll in a hidden tab, and reads at once when the tab shows again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let hidden = true;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    const { stub } = await visit(showing(target(1, waiting)));
    await tick(20000);
    expect(detailCalls(stub)).toHaveLength(1);
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(detailCalls(stub)).toHaveLength(2);
    Reflect.deleteProperty(document, "hidden");
  });

  it("never starts a read while one is still running", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let reads = 0;
    const { stub } = await visit({
      postDetail: () => {
        reads += 1;
        return reads === 1 ? detailAnswer([target(1, waiting)]) : new Promise<Response>(() => undefined);
      },
    });
    await tick(20000);
    expect(detailCalls(stub)).toHaveLength(2);
  });

  it("keeps the rows and says the refresh failed when a poll fails, then recovers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let reads = 0;
    const { host } = await visit({
      postDetail: () => (++reads === 2 ? refusal("internal_error", 500) : detailAnswer([target(1, waiting)])),
    });
    await tick(5100);
    expect(text(host, "post-refresh-note")).toContain("could not refresh");
    expect(all(host, "post-target")).toHaveLength(1);
    await tick(5100);
    expect(byId(host, "post-refresh-note")).toBeNull();
  });
});
