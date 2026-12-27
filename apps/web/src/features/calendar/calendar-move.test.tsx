import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, press, refusal } from "../../../test/support/app";
import { answerOf, item, openCalendar, waitForCards } from "../../../test/support/calendar-api";
import { byId, type Call } from "../../../test/support/composer-api";
import { forgetZone, UNKNOWN } from "../../../test/support/unknown-zone";
import { ToastRegion } from "../../ui/toast";

// Move mode, the keyboard path to a new day: the key starts it on a focused post, the arrows choose the day, Enter saves
// through the schedule call, Escape leaves, and every step is said in a live message that names the zone.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const WEEK = "/w/w1/calendar?view=week&date=2026-12-02";
const BERLIN = { due_tz: "Europe/Berlin", local_due: "2026-12-02T10:00:00" };
const SCHEDULE = "posts/post-a/reschedule";
const live = () => byId("move-live")?.textContent ?? "";

const moved = () =>
  json({
    data: {
      post_id: "post-a",
      variant_id: "a",
      due_at: "2026-12-03T09:00:00.000Z",
      due_tz: "Europe/Berlin",
    },
  });

async function open(
  change: Record<string, unknown> = BERLIN,
  locale: "en" | "ar" = "en",
  answered: (call: Call) => Response = moved,
) {
  const seen: Call[] = [];
  // Today is fixed, so which days are past does not depend on when the test runs.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));
  const opened = await openCalendar(
    WEEK,
    () => answerOf([item("a", "2026-12-02T09:00:00.000Z", "Morning launch", change)]),
    {
      answer: (call) => {
        if (call.path !== SCHEDULE) return undefined;
        seen.push(call);
        return answered(call);
      },
    },
    locale,
  );
  await waitForCards();
  const event = (byId("calendar-card") as HTMLElement).closest<HTMLElement>("[tabindex]") as HTMLElement;
  event.focus();
  return { ...opened, seen, event };
}

describe("starting a move", () => {
  it("starts on the shortcut key with the post focused, and says what to press and in which zone", async () => {
    const { event } = await open();
    press(event, "m");
    expect(live()).toContain('Moving "Morning launch"');
    expect(live()).toContain("Berlin");
    expect(byId("calendar-card")?.getAttribute("data-moving")).toBe("true");
  });

  it("does nothing when no post has focus", async () => {
    await open();
    (document.activeElement as HTMLElement | null)?.blur();
    press(document.body, "m");
    expect(live()).toBe("");
  });

  it("does nothing while single-key shortcuts are off, and starts on the remapped key and not the old one", async () => {
    localStorage.setItem("shoutory.shortcuts", "off");
    const off = await open();
    press(off.event, "m");
    expect(live()).toBe("");
    closeApp();
    localStorage.setItem("shoutory.shortcuts", "on");
    localStorage.setItem("shoutory.move_key", "j");
    const remapped = await open();
    press(remapped.event, "m");
    expect(live()).toBe("");
    press(remapped.event, "j");
    expect(live()).toContain("Moving");
  });

  it("says a post in a zone this browser does not know cannot be given a time here, and starts nothing", async () => {
    forgetZone();
    const { event, seen } = await open({ ...BERLIN, due_tz: UNKNOWN });
    press(event, "m");
    expect(live()).toContain("Your browser does not know this time zone");
    expect(event.getAttribute("aria-disabled")).toBe("true");
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["a viewer, whose list has no move", { actions: [], move_reason: null }, "You cannot move this post."],
    ["a published post", { actions: [], move_reason: "post_published" }, "already published"],
    ["a post being sent", { actions: [], move_reason: "post_in_flight" }, "being sent right now"],
  ])(
    "says why %s cannot be moved, marks it aria-disabled, and starts nothing",
    async (_name, change, words) => {
      const { event, seen } = await open({ ...BERLIN, ...change });
      press(event, "m");
      expect(live()).toContain(words);
      expect(event.getAttribute("aria-disabled")).toBe("true");
      expect(byId("calendar-card")?.getAttribute("data-moving")).toBeNull();
      expect(seen).toEqual([]);
    },
  );
});

describe("a post an approval covers", () => {
  it("sends nothing on Enter and opens the form with the notice, whose save carries the confirmation", async () => {
    const { event, seen } = await open({ ...BERLIN, approval_covers: true });
    press(event, "m");
    press(event, "ArrowRight");
    press(event, "Enter");
    await vi.waitFor(() => expect(byId("reschedule-approval-note")).not.toBeNull());
    expect(seen).toEqual([]);
    expect((byId("schedule-when") as HTMLInputElement).value).toBe("2026-12-03T10:00");
    click(byId("reschedule-save") as HTMLElement);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.body).toMatchObject({ local_due: "2026-12-03T10:00", confirm_approval_reset: true });
  });
});

describe("a post only the server knows will wait", () => {
  const answered = (call: Call) =>
    (call.body as { confirm_approval_reset?: boolean }).confirm_approval_reset
      ? json({ data: { post_id: "post-a", variant_id: "a", outcome: "needs_approval" } })
      : refusal("conflict", 409, { reason: "approval_reset_needs_confirm" });

  // The app mounts the toast region once; the page under test is opened without it. It is unmounted before the page is
  // emptied, so no root is left holding toasts of a body that is gone.
  let toastRoot: Root | undefined;
  beforeEach(() => {
    toastRoot = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => toastRoot?.render(createElement(ToastRegion)));
  });
  afterEach(() => act(() => toastRoot?.unmount()));

  it("opens the form with the notice on the refusal, then says that the post waits", async () => {
    const { event, seen } = await open(BERLIN, "en", answered);
    press(event, "m");
    press(event, "ArrowRight");
    press(event, "Enter");
    await vi.waitFor(() => expect(byId("reschedule-approval-note")).not.toBeNull());
    expect((byId("schedule-when") as HTMLInputElement).value).toBe("2026-12-03T10:00");
    click(byId("reschedule-save") as HTMLElement);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]?.body).toMatchObject({ confirm_approval_reset: true });
    await vi.waitFor(() => expect(document.body.textContent).toContain("It waits for approval"));
  });
});

describe("choosing the day", () => {
  it.each([
    ["en", "ArrowRight", "2026-12-03T10:00"],
    ["en", "ArrowLeft", "2026-12-01T10:00"],
    ["en", "ArrowDown", "2026-12-09T10:00"],
    ["ar", "ArrowLeft", "2026-12-03T10:00"],
    ["ar", "ArrowRight", "2026-12-01T10:00"],
  ] as const)(
    "in %s %s then Enter saves %s, the time of day kept and the zone unchanged",
    async (locale, arrow, local) => {
      const { event, seen } = await open(BERLIN, locale);
      press(event, "m");
      press(event, arrow);
      press(event, "Enter");
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]?.body).toEqual({
        variant_id: "a",
        local_due: local,
        due_tz: "Europe/Berlin",
        expected_due_at: "2026-12-02T09:00:00.000Z",
      });
    },
  );

  it.each([
    ["en", "ArrowRight", "That time has passed"],
    ["ar", "ArrowLeft", "هذا الوقت مضى"],
  ] as const)(
    "refuses a day that has passed in %s and stays on the last day chosen",
    async (locale, forward, words) => {
      const { event, seen } = await open(BERLIN, locale);
      press(event, "m");
      press(event, forward);
      press(event, "ArrowUp");
      expect(live()).toContain(words);
      press(event, "Enter");
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      // A week back from the 3rd is the 26th, past: the target stayed on the 3rd.
      expect(seen[0]?.body).toMatchObject({ local_due: "2026-12-03T10:00" });
    },
  );
});

describe("what is said and how it ends", () => {
  it("says the chosen day and zone at each step, then that it moved after the server answered", async () => {
    const { event } = await open();
    press(event, "m");
    press(event, "ArrowRight");
    expect(live()).toContain("December 3, 2026");
    expect(live()).toContain("Berlin");
    press(event, "Enter");
    await vi.waitFor(() => expect(live()).toContain("Moved to"));
  });

  it("leaves on Escape with nothing sent and the post where it was", async () => {
    const { event, seen } = await open();
    press(event, "m");
    press(event, "ArrowRight");
    press(event, "Escape");
    expect(live()).toContain("Move cancelled");
    press(event, "Enter");
    expect(seen).toEqual([]);
    expect(byId("calendar-card")?.getAttribute("data-moving")).toBeNull();
  });
});

describe("a move ends when focus leaves the post", () => {
  const typingField = () => {
    const field = document.body.appendChild(document.createElement("input"));
    return field;
  };

  it.each([
    ["the Status select", () => byId("calendar-filter-status") as HTMLElement],
    ["a text field", typingField],
  ])("moves nothing on ArrowDown or Enter in %s, and says the move was cancelled", async (_name, target) => {
    const { event, seen } = await open();
    press(event, "m");
    const there = target();
    there.focus();
    for (const key of ["ArrowDown", "Enter"]) await press(there, key);
    expect(live()).toContain("Move cancelled");
    expect(seen).toEqual([]);
    expect(byId("calendar-card")?.getAttribute("data-moving")).toBeNull();
  });

  it("cancels when a refetch removes the post being moved", async () => {
    let gone = false;
    const seen: Call[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));
    const { stream } = await openCalendar(
      WEEK,
      () => answerOf(gone ? [] : [item("a", "2026-12-02T09:00:00.000Z", "Morning launch", BERLIN)]),
      {
        answer: (call) => {
          if (call.path === SCHEDULE) seen.push(call);
          return undefined;
        },
      },
    );
    await waitForCards();
    const event = (byId("calendar-card") as HTMLElement).closest<HTMLElement>("[tabindex]") as HTMLElement;
    event.focus();
    press(event, "m");
    expect(live()).toContain("Moving");
    gone = true;
    act(() => stream.instances[0]?.emit("reset"));
    await vi.waitFor(() => expect(live()).toContain("Move cancelled"));
    expect(seen).toEqual([]);
  });
});
