import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  channelPage,
  click,
  closeApp,
  json,
  mediaRow,
  openApp,
  refusal,
  settle,
} from "../../../test/support/app";
import {
  allById,
  BROKEN,
  byId,
  type Call,
  CH,
  CHANNELS,
  callsOf,
  detailOf,
  POST,
  stubComposerApi,
  typeInto,
  VERSION_1,
  VERSION_2,
  variantRow,
} from "../../../test/support/composer-api";

// The seeded times are in December 2026: the clock starts before them, so no test depends on the day it runs.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const VARIANT = "0190a000-0000-7000-8000-00000000e001";
const SENT = { post_id: POST, variant_ids: [VARIANT] };
const SCHEDULED = {
  ...SENT,
  local_due: "2026-12-01T11:00",
  due_tz: "Africa/Cairo",
  due_at: "2026-12-01T09:00:00.000Z",
};

interface Setup {
  detail?: () => Response | Promise<Response>;
  schedule?: (call: Call) => Response | Promise<Response>;
  publish?: (call: Call) => Response | Promise<Response>;
  unschedule?: (call: Call) => Response | Promise<Response>;
  cancel?: (call: Call) => Response | Promise<Response>;
  patch?: (call: Call) => Response;
  channels?: unknown[];
  media?: () => Response;
}

const WRITES = { schedule: SCHEDULED, publish: SENT, unschedule: SENT } as const;

function answerFor(setup: Setup, call: Call) {
  if (call.method === "PATCH") return setup.patch?.(call);
  if (call.method === "GET" && call.path === `posts/${POST}`) {
    return (setup.detail ?? (() => detailOf([variantRow(CH.short, "Short words")])))();
  }
  if (call.path.endsWith("/cancel")) return setup.cancel?.(call);
  if (call.path.startsWith("media/")) return setup.media?.();
  const name = (Object.keys(WRITES) as (keyof typeof WRITES)[]).find(
    (one) => call.path === `posts/${POST}/${one}`,
  );
  return name === undefined ? undefined : (setup[name]?.(call) ?? json({ data: WRITES[name] }));
}

async function open(setup: Setup = {}, locale: "en" | "ar" = "en", query = "") {
  const stub = stubComposerApi({
    channelList: () => channelPage(setup.channels ?? CHANNELS, null, []),
    answer: (call) => answerFor(setup, call),
  });
  const opened = await openApp(`/w/w1/posts/${POST}/edit${query}`, locale);
  await settle();
  return { stub, ...opened };
}

const when = (value: string) => {
  typeInto(byId("schedule-when") as HTMLInputElement, value);
  return settle();
};
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const disabled = (id: string) => byId(id)?.getAttribute("aria-disabled") === "true";
const reasonOf = (id: string) =>
  document.getElementById(byId(id)?.getAttribute("aria-describedby") ?? "")?.textContent ?? "";

const TARGET_EN = "0190a000-0000-7000-8000-00000000e011";
const TARGET_AR = "0190a000-0000-7000-8000-00000000e012";
const twoLanguages = () => {
  const targets = [
    [TARGET_EN, "en"],
    [TARGET_AR, "ar"],
  ].map(([id, locale]) => ({
    variant_id: id,
    channel_id: CH.short,
    locale,
    schedule_state: "draft",
    published_at: null,
    due_at: null,
    due_tz: null,
    hold_reason: null,
    actions: ["schedule", "publish_now", "duplicate"],
  }));
  return json({
    data: {
      id: POST,
      status: "draft",
      current_version_id: VERSION_2,
      variants: [
        variantRow(CH.short, "English words", { locale: "en" }),
        variantRow(CH.short, "كلمات عربية", { locale: "ar" }),
      ],
      targets,
    },
  });
};

describe("a post in two languages of one channel", () => {
  it.each(["schedule", "publish"] as const)("%s sends the target of each language", async (action) => {
    const { stub } = await open({ detail: twoLanguages });
    if (action === "schedule") {
      await when("2026-12-01T11:00");
      await press("schedule-submit");
    } else {
      await press("publish-now");
    }
    const [call] = callsOf(stub, "POST", `/posts/${POST}/${action}`);
    const sent = call?.body as { variant_ids: string[] } | undefined;
    expect(sent?.variant_ids.toSorted()).toEqual([TARGET_EN, TARGET_AR]);
  });
});

describe("a new post with nothing written", () => {
  it("asks for the post, and claims nothing of what stops it", async () => {
    stubComposerApi({ channelList: () => channelPage(CHANNELS, null, []) });
    const { host } = await openApp("/w/w1/posts/new");
    await settle();
    expect(reasonOf("publish-now")).toBe("Write your post first.");
    expect(host.textContent).not.toContain("Nothing stops this post");
    expect(host.textContent).not.toContain("Wait for your changes to be saved");
  });
});

describe("scheduling in the workspace zone", () => {
  it("names the zone, sends the wall time with a key and says when it is scheduled, staying on the page", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    const { stub, router } = await open();
    expect(document.body.textContent).toContain("Time zone: Cairo");
    const live = byId("publish-live");
    expect(live).not.toBeNull();
    await when("2026-12-01T11:00");
    expect(document.body.textContent).not.toContain("Scheduled for");
    await press("schedule-submit");
    const [call] = callsOf(stub, "POST", `/posts/${POST}/schedule`);
    expect(call?.body).toEqual({
      local_due: "2026-12-01T11:00",
      due_tz: "Africa/Cairo",
      variant_ids: [VARIANT],
    });
    expect(call?.headers["Idempotency-Key"]).toBeTruthy();
    expect(byId("schedule-done")?.textContent).toContain("Scheduled for");
    expect(byId("schedule-done")?.textContent).toContain("Cairo");
    expect(byId("publish-live")).toBe(live);
    expect(live?.contains(byId("schedule-done"))).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}/edit`);
    await press("schedule-open");
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}`);
  });

  it("a time that has passed says so and sends nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    const { stub } = await open();
    await when("2026-11-28T11:00");
    await press("schedule-submit");
    expect(byId("schedule-problem")?.textContent).toContain("That time has passed");
    expect(callsOf(stub, "POST", "/schedule")).toHaveLength(0);
  });

  it("text over the limit keeps scheduling and publishing unavailable, with the reason", async () => {
    await open({ detail: () => detailOf([variantRow(CH.short, "x".repeat(32))]) });
    await when("2026-12-01T11:00");
    expect(disabled("schedule-submit")).toBe(true);
    expect(disabled("publish-now")).toBe(true);
    expect(reasonOf("schedule-submit")).toContain("Fix");
  });

  it("a channel that needs reconnecting cannot be scheduled even though the draft keeps it", async () => {
    await open({
      channels: [...CHANNELS, BROKEN],
      detail: () => detailOf([variantRow(BROKEN.id, "Short words")]),
    });
    await when("2026-12-01T11:00");
    expect(disabled("schedule-submit")).toBe(true);
    expect(reasonOf("schedule-submit")).toContain("Reconnect needed");
  });
});

describe("the reason a send waits for the checks", () => {
  it.each([
    ["en", "Fix 1 problem in the checks first."],
    ["ar", "أصلح مشكلة واحدة في الفحوص أولًا."],
  ] as const)("names one problem as one, in %s", async (locale, words) => {
    await open({ detail: () => detailOf([variantRow(CH.short, "x".repeat(32))]) }, locale);
    expect(reasonOf("publish-now")).toBe(words);
  });
});

const issues = [{ variant: 0, key: "text", reason: "too_long" }];
const withLists = (details: Record<string, unknown>, status: number, code: string) =>
  json({ error: { code, message: "words the user must never see", requestId: "req-42", details } }, status);

describe("a post an approval covers", () => {
  const covered = () =>
    detailOf([variantRow(CH.short, "Short words")], undefined, {}, undefined, { approval_covers: true });

  it.each([
    ["a policy covers the post", covered, "Submit for approval"],
    ["no policy covers the post", undefined, "Schedule"],
  ])("when %s, the button says %s", async (_name, detail, label) => {
    await open(detail === undefined ? {} : { detail });
    expect(byId("schedule-submit")?.textContent).toBe(label);
  });

  it("names who will review the post, step by step, only when a policy covers it", async () => {
    const reviewers = [
      { step_no: 1, kind: "members", min_approvals: 2, role_label: null, names: ["Mona", "Ali"] },
      { step_no: 2, kind: "portal", min_approvals: 1, role_label: null, names: [] },
    ];
    await open({
      detail: () =>
        detailOf([variantRow(CH.short, "Short words")], undefined, {}, undefined, {
          approval_covers: true,
          approval_reviewers: reviewers,
        }),
    });
    const line = byId("approval-reviewers")?.textContent ?? "";
    expect(line).toContain("Step 1: \u2068Mona\u2069, \u2068Ali\u2069 (2 approvals needed)");
    expect(line).toContain("Step 2: The client, in the review portal");
    closeApp();
    await open({});
    expect(byId("approval-reviewers")).toBeNull();
  });

  it("shows that the post waits for approval, not that it is scheduled, when the server says needs_approval", async () => {
    await open({
      detail: covered,
      schedule: () => json({ data: { ...SCHEDULED, outcome: "needs_approval", request_id: "request-1" } }),
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    expect(byId("approval-submitted")?.textContent).toContain("Submitted for approval");
    expect(byId("schedule-done")).toBeNull();
  });

  it("asks once more when the change would end an approval, then sends the confirmation", async () => {
    const seen: Call[] = [];
    await open({
      schedule: (call) => {
        seen.push(call);
        return seen.length === 1
          ? refusal("conflict", 409, { reason: "approval_reset_needs_confirm" })
          : json({ data: { ...SCHEDULED, outcome: "needs_approval", request_id: "request-1" } });
      },
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    expect(byId("approval-reset-note")).not.toBeNull();
    expect(byId("schedule-failure")).toBeNull();
    await press("schedule-submit");
    expect(seen[0]?.body).not.toHaveProperty("confirm_approval_reset");
    expect(seen[1]?.body).toMatchObject({ confirm_approval_reset: true });
    expect(byId("approval-submitted")).not.toBeNull();
  });
});

describe("scheduling a post the client holds", () => {
  it("asks once more before it lifts the hold, then sends the confirmation", async () => {
    const seen: Call[] = [];
    await open({
      schedule: (call) => {
        seen.push(call);
        return seen.length === 1
          ? refusal("conflict", 409, { reason: "held_by_client" })
          : json({ data: SCHEDULED });
      },
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    expect(byId("hold-release-note")?.textContent).toContain("A client put this post on hold");
    expect(byId("schedule-failure")).toBeNull();
    await press("schedule-submit");
    expect(seen[0]?.body).not.toHaveProperty("confirm_hold_release");
    expect(seen[1]?.body).toMatchObject({ confirm_hold_release: true });
  });

  it("offers Cancel, which closes the question without the confirmation", async () => {
    const seen: Call[] = [];
    await open({
      schedule: (call) => {
        seen.push(call);
        return refusal("conflict", 409, { reason: "held_by_client" });
      },
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    await press("hold-release-cancel");
    expect(byId("hold-release-note")).toBeNull();
    expect(document.activeElement).toBe(byId("schedule-submit"));
    await press("schedule-submit");
    expect(seen[1]?.body).not.toHaveProperty("confirm_hold_release");
  });
});

describe("scheduling a post a restore holds", () => {
  it("leaves out a held channel and says where to answer for it", async () => {
    const seen = await schedulingHeld([BYTES]);
    const [line, ...rest] = allById("restore-left-out");
    expect(rest).toEqual([]);
    expect(line?.textContent).toContain("Bytes One");
    expect(line?.textContent).toContain(
      "is held after a restore. Say on the post page whether it was posted.",
    );
    expect(line?.querySelector("a")?.getAttribute("href")).toBe(`/w/w1/posts/${POST}`);
    await press("schedule-submit");
    expect(seen.map((call) => call.body)).toEqual([expect.objectContaining({ variant_ids: [VARIANT] })]);
    expect(seen[0]?.body).not.toHaveProperty("confirm_hold_release");
  });

  it("leaves a held channel to the post page whatever the address names", async () => {
    const seen = await schedulingHeld([BYTES], BYTES);
    expect(allById("restore-left-out")).toHaveLength(1);
    await press("schedule-submit");
    expect(seen.map((call) => call.body)).toEqual([expect.objectContaining({ variant_ids: [VARIANT] })]);
    expect(seen[0]?.body).not.toHaveProperty("confirm_hold_release");
  });

  it("does not offer to lift a hold the page did not show", async () => {
    const asked = refusal("conflict", 409, { reason: "held_by_restore" });
    const seen = await schedulingHeld([], undefined, asked);
    await press("schedule-submit");
    expect(byId("schedule-failure")).not.toBeNull();
    await press("schedule-submit");
    expect(seen[1]?.body).not.toHaveProperty("confirm_hold_release");
  });
});

const BYTES = "0190a000-0000-7000-8000-00000000e002";
// Two channels of one post; a restore holds the targets named.
const heldDetail = (held: readonly string[]) =>
  json({
    data: {
      id: POST,
      status: "scheduled",
      current_version_id: VERSION_2,
      variants: [variantRow(CH.short, "Short words"), variantRow(CH.bytes, "Bytes words")],
      targets: [
        [VARIANT, CH.short],
        [BYTES, CH.bytes],
      ].map(([id = "", channel]) => ({
        variant_id: id,
        channel_id: channel,
        schedule_state: "draft",
        published_at: null,
        due_at: null,
        due_tz: null,
        hold_reason: held.includes(id) ? "held_restore" : null,
        actions: ["schedule", "duplicate"],
      })),
    },
  });

// Opens that post, from the address of one target when `named`, with a time chosen; the first schedule may be refused.
async function schedulingHeld(held: readonly string[], named?: string, first?: Response) {
  const seen: Call[] = [];
  await open(
    {
      detail: () => heldDetail(held),
      schedule: (call) => {
        seen.push(call);
        return seen.length === 1 && first !== undefined ? first : json({ data: SCHEDULED });
      },
    },
    "en",
    named === undefined ? "" : `?variant=${named}`,
  );
  await when("2026-12-01T11:00");
  return seen;
}

describe("a changed post that waits for approval", () => {
  it("says Submit for approval, not Update schedule", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    let changed = false;
    await open({
      detail: () =>
        detailOf(
          [variantRow(CH.short, "Short words")],
          ["edit", "schedule"],
          {
            schedule_state: "needs_approval",
            due_at: "2026-12-01T09:00:00.000Z",
            due_tz: "Africa/Cairo",
            unscheduled_change: changed,
          },
          undefined,
          { approval_covers: true },
        ),
      patch: () => {
        changed = true;
        return json({ data: { id: POST, version_id: VERSION_2 } });
      },
    });
    typeInto(document.querySelector('[data-testid="composer-base"]') as HTMLTextAreaElement, "Changed words");
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(byId("schedule-submit")?.textContent).toBe("Submit for approval");
  });
});

describe("the prompt that asks for the confirmation", () => {
  const ask = async () => {
    const seen: Call[] = [];
    await open({
      schedule: (call) => {
        seen.push(call);
        return refusal("conflict", 409, { reason: "approval_reset_needs_confirm" });
      },
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    return seen;
  };

  it("is announced as an alert and takes the focus", async () => {
    await ask();
    const note = byId("approval-reset-note") as HTMLElement;
    expect(note.getAttribute("role")).toBe("alert");
    expect(document.activeElement).toBe(note);
  });

  it("offers Cancel, which closes it so the next press asks again without the confirmation", async () => {
    const seen = await ask();
    await press("approval-reset-cancel");
    expect(byId("approval-reset-note")).toBeNull();
    await press("schedule-submit");
    expect(seen).toHaveLength(2);
    expect(seen[1]?.body).not.toHaveProperty("confirm_approval_reset");
  });

  it("returns the focus to the schedule button after Cancel", async () => {
    await ask();
    await press("approval-reset-cancel");
    expect(document.activeElement).toBe(byId("schedule-submit"));
  });

  it("is cleared when the time changes, so the new time is asked about afresh", async () => {
    const seen = await ask();
    await when("2026-12-02T11:00");
    expect(byId("approval-reset-note")).toBeNull();
    await press("schedule-submit");
    expect(seen[1]?.body).not.toHaveProperty("confirm_approval_reset");
  });
});

const OF_A_FILE: [string, () => Response, string, string][] = [
  [
    "a file that cannot be used",
    () => refusal("unprocessable_content", 422, { reason: "media_unavailable" }),
    "schedule-failure",
    "A file cannot be used",
  ],
  [
    "a picture whose smaller copy is still being made",
    () => refusal("unprocessable_content", 422, { reason: "media_preparing" }),
    "schedule-failure",
    "Wait until it is ready",
  ],
];

describe("what the server refuses", () => {
  it.each<[string, () => Response, string, string]>([
    [
      "a time that does not exist",
      () => refusal("unprocessable_content", 422, { reason: "local_time_nonexistent" }),
      "schedule-problem",
      "This time does not exist on",
    ],
    [
      "a channel that is not connected",
      () => refusal("conflict", 409, { reason: "channel_not_connected" }),
      "schedule-failure",
      "needs to be reconnected",
    ],
    ...OF_A_FILE,
    [
      "a post that changed under the schedule",
      () => refusal("conflict", 409, { reason: "version_changed" }),
      "schedule-failure",
      "changed while you were looking",
    ],
    [
      "an approval policy that only the author could satisfy",
      () => refusal("conflict", 409, { reason: "no_eligible_approver" }),
      "schedule-failure",
      "Add an approver who did not write the post or send it for approval.",
    ],
    [
      "someone else's post that is about to go out",
      () => refusal("forbidden", 403, { reason: "publish_resolve_needed" }),
      "schedule-failure",
      "Ask its author, an Admin or an Owner to stop it",
    ],
    [
      "a post that already waits for approval",
      () => refusal("conflict", 409, { reason: "request_already_open" }),
      "schedule-failure",
      "already waiting for approval",
    ],
    [
      "a post that is already live",
      () => withLists({ reason: "use_edit", actions: ["edit", "duplicate"] }, 409, "conflict"),
      "schedule-failure",
      "Duplicate to draft",
    ],
  ])("%s is explained and nothing is said to be scheduled", async (_name, answer, where, words) => {
    await open({ schedule: answer });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    expect(byId(where)?.textContent).toContain(words);
    expect(document.body.textContent).not.toContain("Scheduled for");
  });
});

describe("a time that needs a choice, and a strict answer", () => {
  it("a time that happens twice asks earlier or later and sends the choice", async () => {
    let first = true;
    const { stub } = await open({
      schedule: () => {
        const answer = first
          ? refusal("unprocessable_content", 422, { reason: "local_time_ambiguous" })
          : json({ data: SCHEDULED });
        first = false;
        return answer;
      },
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    await click(byId("fold-later") as HTMLElement);
    await settle();
    await press("schedule-submit");
    const calls = callsOf(stub, "POST", "/schedule");
    expect(calls[1]?.body).toEqual({
      local_due: "2026-12-01T11:00",
      due_tz: "Africa/Cairo",
      variant_ids: [VARIANT],
      fold: "later",
    });
  });

  it("a variable the server found left in the text is named under that channel's text", async () => {
    await open({
      schedule: () =>
        withLists(
          {
            reason: "variant_invalid",
            issues: [{ variant: 0, key: "text", reason: "variable_unresolved", names: ["shop", "name"] }],
          },
          422,
          "unprocessable_content",
        ),
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    await click(allById("tab-channel")[0] as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain("shop");
    expect(document.body.textContent).toContain("name");
  });
});

describe("a refusal about one file", () => {
  it("a copy that could not be made is refused naming the file and the channel", async () => {
    const id = "0190a000-0000-7000-8000-0000000001a1";
    const details = {
      reason: "media_unavailable",
      rule: "media_too_large",
      channel_id: CH.short,
      media_id: id,
    };
    await open({
      schedule: () => withLists(details, 422, "unprocessable_content"),
      media: () => json({ data: mediaRow({ id, file_name: "big.png" }) }),
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    await settle();
    const refused = byId("schedule-failure")?.textContent ?? "";
    expect(refused).toContain("big.png");
    expect(refused).toContain("Short One");
  });

  it("a file whose name cannot be read is called this file, and the sentence does not start empty", async () => {
    const media_id = "0190a000-0000-7000-8000-0000000001a2";
    const details = { reason: "media_unavailable", rule: "media_too_large", channel_id: CH.short, media_id };
    await open({
      schedule: () => withLists(details, 422, "unprocessable_content"),
      media: () => withLists({}, 404, "not_found"),
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    await settle();
    expect(byId("schedule-failure")?.textContent).toContain("This file cannot be sent to");
  });

  it("the strict answer for a variant shows under the text of that channel", async () => {
    await open({
      schedule: () => withLists({ reason: "variant_invalid", issues }, 422, "unprocessable_content"),
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    await click(allById("tab-channel")[0] as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain("The text is too long for Short One");
  });
});

describe("pressing the buttons", () => {
  it("a second press while the first is working sends one request", async () => {
    let release: (answer: Response) => void = () => undefined;
    const { stub } = await open({ schedule: () => new Promise<Response>((done) => (release = done)) });
    await when("2026-12-01T11:00");
    const button = byId("schedule-submit") as HTMLElement;
    await click(button);
    await click(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    await act(async () => release(json({ data: SCHEDULED })));
    expect(callsOf(stub, "POST", "/schedule")).toHaveLength(1);
  });

  it("a retry after a lost answer keeps its key and a new press gets a new one", async () => {
    let tries = 0;
    const { stub } = await open({
      schedule: () => {
        tries += 1;
        return tries === 1
          ? Promise.reject(new TypeError("network"))
          : refusal("conflict", 409, { reason: "post_in_flight" });
      },
    });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    await press("schedule-submit");
    await press("schedule-submit");
    const keys = callsOf(stub, "POST", "/schedule").map((call) => call.headers["Idempotency-Key"]);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
  });
});

async function published(setup: Setup = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
  const opened = await open(setup);
  await press("publish-now");
  return opened;
}
const after = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe("publish now and the Undo", () => {
  it("says it went to the queue, never Published, and offers an Undo that has no countdown", async () => {
    const { stub } = await published();
    expect(callsOf(stub, "POST", `/posts/${POST}/publish`)[0]?.body).toEqual({ variant_ids: [VARIANT] });
    expect(byId("publish-sent")?.textContent).toContain("Sent to the queue");
    expect(byId("publish-live")?.contains(byId("publish-sent"))).toBe(true);
    expect(document.body.textContent).not.toContain("Published");
    expect(byId("publish-undo")?.textContent).toContain("Undo (until sending starts)");
    await after(10_000);
    expect(byId("publish-undo")?.textContent).toContain("Undo (until sending starts)");
  });

  it("Undo takes the post back out of the queue", async () => {
    const { stub, router } = await published();
    await press("publish-undo");
    expect(callsOf(stub, "POST", "/unschedule")[0]?.body).toEqual({ variant_ids: [VARIANT] });
    expect(byId("publish-undo")).toBeNull();
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}/edit`);
  });

  it("stays on the page, with an Open post link, until the person moves on", async () => {
    const { router } = await published();
    await after(10_000);
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}/edit`);
    await press("publish-open");
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}`);
  });
});

describe("Publish now from a stale tab sends nothing and opens the conflict", () => {
  // Someone else saved since this page read the post: the server refuses, and the page asks whose words stay.
  const stale = () => refusal("precondition_failed", 412, { current_version_id: VERSION_2 });

  it.each([
    ["publish", "publish-now"],
    ["schedule", "schedule-submit"],
  ] as const)(
    "%s sends the version the page read and opens the conflict on a refusal",
    async (path, button) => {
      const { stub } = await open({ [path]: stale });
      await when("2026-12-01T11:00");
      await press(button);
      const [sent] = callsOf(stub, "POST", `/posts/${POST}/${path}`);
      expect(sent?.headers["If-Match"]).toBe(`"${VERSION_1}"`);
      expect(byId("conflict-dialog")).not.toBeNull();
      expect(byId("publish-sent")).toBeNull();
    },
  );
});

describe("the fields while a post sent now is on its way", () => {
  const base = () => byId("composer-base") as HTMLTextAreaElement;

  it("take no writing until Undo, so nothing is saved that will not be sent", async () => {
    await published();
    expect(base().readOnly).toBe(true);
    expect(byId("post-going")?.textContent).toContain("Undo");
    await press("publish-undo");
    expect(base().readOnly).toBe(false);
    expect(byId("post-going")).toBeNull();
  });

  it("are read again until the post is out, and then the sending line gives way to it", async () => {
    let out = false;
    await published({
      detail: () =>
        out
          ? detailOf([variantRow(CH.short, "Short words")], ["duplicate"], {
              schedule_state: "published",
              published_at: "2026-11-28T10:00:05.000Z",
            })
          : detailOf([variantRow(CH.short, "Short words")]),
    });
    out = true;
    await after(6_000);
    await settle();
    expect(byId("post-out")).not.toBeNull();
    expect(byId("publish-sent")).toBeNull();
    expect(byId("save-failure")).toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent ?? "").not.toContain("already live");
  });
});

describe("an Undo that came too late", () => {
  it("says sending has started and offers the Cancel the server lists", async () => {
    const OPERATION = "0190a000-0000-7000-8000-0000000006b1";
    let started = false;
    const { stub } = await published({
      detail: () =>
        started
          ? detailOf([variantRow(CH.short, "Short words")], ["cancel", "duplicate"], {
              schedule_state: "in_progress",
              operation: { id: OPERATION },
            })
          : detailOf([variantRow(CH.short, "Short words")]),
      unschedule: () => {
        started = true;
        return refusal("conflict", 409, { reason: "post_in_flight" });
      },
      cancel: () => json({ data: { operation_id: OPERATION, state: "cancelled" } }),
    });
    await press("publish-undo");
    expect(byId("publish-started")?.textContent).toContain("has started sending");
    await press("publish-cancel");
    expect(callsOf(stub, "POST", `/operations/${OPERATION}/cancel`)).toHaveLength(1);
    expect(byId("publish-cancel")).toBeNull();
  });

  it("offers no Cancel when the server lists none", async () => {
    await published({ unschedule: () => refusal("conflict", 409, { reason: "post_in_flight" }) });
    await press("publish-undo");
    expect(byId("publish-started")?.textContent).toContain("has started sending");
    expect(byId("publish-cancel")).toBeNull();
    expect(byId("publish-open")).not.toBeNull();
  });
});

describe("a channel that is turned off", () => {
  const off = () =>
    open({
      channels: CHANNELS.map((one) => (one.id === CH.short ? { ...one, connection_state: "disabled" } : one)),
    });
  const line = "Short One is turned off. The post is held there until you turn it on.";
  const said = () => byId("turned-off")?.textContent?.replace(/[⁨⁩]/g, "");

  it("is named in the checks, which no longer say that nothing stops the post", async () => {
    await off();
    expect(said()).toBe(line);
    expect(byId("composer-checks")?.textContent).not.toContain("Nothing stops");
  });

  it("is named again under a post sent to the queue", async () => {
    await off();
    await press("publish-now");
    expect(byId("publish-sent")?.parentElement?.textContent?.replace(/[⁨⁩]/g, "")).toContain(line);
  });
});

describe("an edited scheduled post after a reload", () => {
  const scheduled = {
    schedule_state: "scheduled",
    due_at: "2026-12-01T09:00:00.000Z",
    due_tz: "UTC",
    unscheduled_change: true,
  };
  const reopen = (change: Record<string, unknown> = {}, top: Record<string, unknown> = {}) =>
    open({
      detail: () =>
        detailOf(
          [variantRow(CH.short, "Short words")],
          ["schedule", "publish_now", "unschedule"],
          { ...scheduled, ...change },
          undefined,
          top,
        ),
    });

  it.each([
    ["", {}, /will still post the scheduled version at .* until you update the schedule\./],
    [" where approval covers", { approval_covers: true }, /until the new version is approved\./],
  ])("says so after a reload%s", async (_title, top, line) => {
    await reopen({}, top);
    expect(byId("unscheduled-changes")?.textContent).toContain(
      "Your changes are saved but not scheduled yet",
    );
    expect(byId("unscheduled-changes")?.textContent).toMatch(line);
    if (!("approval_covers" in top)) expect(byId("schedule-submit")?.textContent).toBe("Update schedule");
  });

  it.each([
    ["waits for approval", { schedule_state: "needs_approval" }],
    ["is on hold by the client", { schedule_state: "scheduled", hold_reason: "held_client" }],
    ["is held after a restore", { schedule_state: "scheduled", hold_reason: "held_restore" }],
    ["sits in a paused queue", { schedule_state: "scheduled", hold_reason: "held_queue_paused" }],
  ])("claims nothing will go out for a channel that %s", async (_title, target) => {
    await reopen(target);
    expect(byId("unscheduled-changes")).toBeNull();
  });
});

describe("a channel that is still to be sent", () => {
  const LOCKED = "This channel is scheduled or waiting for approval. Unschedule it first, then remove it.";
  const box = (channel: string) =>
    allById("picker-channel")
      .map((row) => row.querySelector("input") as HTMLInputElement)
      .find((input) => input.value === channel) as HTMLInputElement;
  const describedWords = (input: HTMLElement) =>
    document.getElementById(input.getAttribute("aria-describedby") ?? "")?.textContent;

  it.each(["scheduled", "needs_approval", "approved"])(
    "locks a channel that is %s and says why",
    async (schedule_state) => {
      await open({
        detail: () =>
          detailOf([variantRow(CH.short, "Short words")], ["schedule", "unschedule"], {
            schedule_state,
            due_at: "2026-12-01T09:00:00.000Z",
            due_tz: "UTC",
          }),
      });
      const input = box(CH.short);
      expect([input.checked, input.disabled, input.getAttribute("aria-disabled")]).toEqual([
        true,
        false,
        "true",
      ]);
      expect(describedWords(input)).toBe(LOCKED);
      await click(input);
      await settle();
      expect(box(CH.short).checked).toBe(true);
      const all = byId("picker-all")?.querySelector("input") as HTMLInputElement;
      // Every channel first, then none: the locked one stays.
      await click(all);
      await settle();
      expect([box(CH.short).checked, box(CH.bytes).checked]).toEqual([true, true]);
      await click(all);
      await settle();
      expect([box(CH.short).checked, box(CH.bytes).checked]).toEqual([true, false]);
    },
  );
});

describe("what the edit page says of a stored schedule", () => {
  const DUE = { due_at: "2026-12-01T09:00:00.000Z", due_tz: "Africa/Cairo" };
  const UNSCHEDULE = "Open the post to unschedule it";
  const loaded = (change: Record<string, unknown>) =>
    open({
      detail: () =>
        detailOf([variantRow(CH.short, "Short words")], ["schedule", "unschedule"], { ...DUE, ...change }),
    });
  const said = () => byId("stored-schedule")?.textContent?.replace(/[⁦-⁩]/g, "") ?? null;

  it.each([
    ["scheduled", /^Scheduled for .+ \(Cairo\)\./],
    ["needs_approval", /^Waiting for approval, for .+ \(Cairo\)\./],
    ["approved", /^Waiting for approval, for .+ \(Cairo\)\./],
  ])("says of a %s post when it goes, and links to where it is unscheduled", async (schedule_state, line) => {
    await loaded({ schedule_state });
    expect(said()).toMatch(line);
    const link = byId("stored-schedule")?.querySelector("a");
    expect([link?.textContent, link?.getAttribute("href")]).toEqual([UNSCHEDULE, `/w/w1/posts/${POST}`]);
  });

  it("says nothing of a time for a draft", async () => {
    await loaded({ schedule_state: "draft", due_at: null, due_tz: null });
    expect(said()).toBeNull();
  });

  it.each([
    ["held_restore", "This post is held after a restore."],
    ["held_client", "A client put this post on hold."],
    ["held_media", "A file of this post is still being prepared or was not accepted, so the post waits."],
    ["held_queue_paused", "The queue is paused, so this post is held."],
    ["over_budget", "This is over the agent's daily limit, so it waits for a person."],
  ])("never reads scheduled for a post with %s", async (hold_reason, words) => {
    await loaded({ schedule_state: "scheduled", hold_reason });
    expect(said()).toContain(words);
    expect(said()).not.toContain("Scheduled for");
  });

  it("names the held channel where another is not held", async () => {
    const rows = [variantRow(CH.short, "Short words"), variantRow(CH.bytes, "Byte words")];
    const targets = rows.map((row, at) => ({
      variant_id: `0190a000-0000-7000-8000-00000000e00${at + 1}`,
      channel_id: row.channel_id,
      schedule_state: "scheduled",
      published_at: null,
      hold_reason: at === 0 ? "held_client" : null,
      actions: ["unschedule"],
      ...DUE,
    }));
    const data = { id: POST, status: "scheduled", current_version_id: VERSION_2, variants: rows, targets };
    await open({ detail: () => json({ data }) });
    const name = CHANNELS.find((one) => one.id === CH.short)?.display_name;
    expect(said()).toContain(`${name}: A client put this post on hold.`);
    expect(said()).toContain("Scheduled for");
  });
});

describe("a stored schedule with more than one time", () => {
  const DUE = { due_at: "2026-12-01T09:00:00.000Z", due_tz: "Africa/Cairo" };
  const said = () => byId("stored-schedule")?.textContent?.replace(/[⁦-⁩]/g, "") ?? null;

  it("names the channels of each time", async () => {
    const rows = [variantRow(CH.short, "Short words"), variantRow(CH.bytes, "Byte words")];
    const targets = rows.map((row, at) => ({
      variant_id: `0190a000-0000-7000-8000-00000000e00${at + 1}`,
      channel_id: row.channel_id,
      schedule_state: "scheduled",
      published_at: null,
      hold_reason: null,
      actions: ["unschedule"],
      ...DUE,
      due_at: `2026-12-0${at + 1}T09:00:00.000Z`,
    }));
    const data = { id: POST, status: "scheduled", current_version_id: VERSION_2, variants: rows, targets };
    await open({ detail: () => json({ data }) });
    for (const id of [CH.short, CH.bytes]) {
      const name = CHANNELS.find((one) => one.id === id)?.display_name;
      expect(said()).toContain(`${name}: Scheduled for`);
    }
  });
});

describe("a change to a scheduled post", () => {
  it("is saved first and then offered as Update schedule for just that variant, keeping the time", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    let changed = false;
    const { stub } = await open({
      detail: () =>
        detailOf([variantRow(CH.short, "Short words")], ["schedule", "publish_now", "unschedule"], {
          schedule_state: "scheduled",
          due_at: "2026-12-01T09:00:00.000Z",
          due_tz: "Africa/Cairo",
          unscheduled_change: changed,
        }),
      patch: () => {
        changed = true;
        return json({ data: { id: POST, version_id: VERSION_2 } });
      },
      schedule: () => {
        changed = false;
        return json({ data: SCHEDULED });
      },
    });
    expect(byId("unscheduled-changes")).toBeNull();
    typeInto(document.querySelector('[data-testid="composer-base"]') as HTMLTextAreaElement, "Changed words");
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(byId("schedule-submit")?.textContent).toContain("Update schedule");
    await click(byId("schedule-submit") as HTMLElement);
    await settle();
    const [call] = callsOf(stub, "POST", "/schedule");
    expect(call?.body).toEqual({
      local_due: "2026-12-01T11:00",
      due_tz: "Africa/Cairo",
      variant_ids: [VARIANT],
    });
    expect(byId("unscheduled-changes")).toBeNull();
  });
});

// Reading the post again adds a line to the channel list above the answer. An "Open post" button drawn before that line
// moves between the press and the release, and the press is lost.
describe("the answer to scheduling and the post read again", () => {
  const draft = () => detailOf([variantRow(CH.short, "Short words")]);
  const LINE = "This channel is scheduled or waiting for approval";
  const ANSWERS = {
    "a time": ["scheduled", SCHEDULED, "schedule-done"],
    "a request for approval": [
      "needs_approval",
      { ...SCHEDULED, outcome: "needs_approval" },
      "approval-submitted",
    ],
  } as const;

  it.each(Object.keys(ANSWERS) as (keyof typeof ANSWERS)[])(
    "offers to open the post only once nothing above can change, after %s",
    async (how) => {
      const [state, answer, shownAs] = ANSWERS[how];
      let release: () => void = () => undefined;
      let reads = 0;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const again = () =>
        detailOf([variantRow(CH.short, "Short words")], ["duplicate"], { schedule_state: state });
      const detail = () => (reads++ === 0 ? draft() : held.then(again));
      const { router } = await open({ detail, schedule: () => json({ data: answer }) });
      await when("2026-12-01T11:00");
      await press("schedule-submit");
      expect(byId("schedule-open")).toBeNull();
      release();
      await settle();
      expect(byId(shownAs)).not.toBeNull();
      expect(document.body.textContent).toContain(LINE);
      await press("schedule-open");
      expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}`);
    },
  );

  it("still says what was answered when the post cannot be read again", async () => {
    let reads = 0;
    const detail = () => (reads++ === 0 ? draft() : refusal("internal_error", 500));
    await open({ detail });
    await when("2026-12-01T11:00");
    await press("schedule-submit");
    expect(byId("schedule-done")).not.toBeNull();
  });
});
