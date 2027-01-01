import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, refusal } from "../../../test/support/app";
import {
  answerOf,
  cardTexts,
  item,
  openCalendar,
  SEEDED,
  waitForCards,
} from "../../../test/support/calendar-api";
import { byId, type Call } from "../../../test/support/composer-api";
import { forgetZone, UNKNOWN } from "../../../test/support/unknown-zone";

// The calendar screen: the four views over the items one read answers, the range in the address, the week and the view it
// opens with, and what a late or failed read does. The filters, the quick view and the live stream have their own files.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const calendarCalls = (calls: Call[]) => calls.filter((call) => call.path === "calendar");
const WEEK = "/w/w1/calendar?view=week&date=2026-12-02";

describe("the calendar screen", () => {
  const BOTH = ["Morning launch", "Second post"];
  const FIRST = ["Morning launch"];
  // The two posts meet, and a week's column holds one card in a place with the rest behind a count.
  it.each([
    ["month", BOTH, undefined],
    ["week", FIRST, "+1"],
    ["day", BOTH, undefined],
    ["list", BOTH, undefined],
  ] as const)("shows the seeded items in the %s view", async (view, cards, more) => {
    const { host } = await openCalendar(`/w/w1/calendar?view=${view}&date=2026-12-02`);
    await waitForCards();
    expect(cardTexts()).toEqual(expect.arrayContaining([...cards]));
    expect(cardTexts().includes("Second post")).toBe(cards.includes("Second post"));
    expect(host.querySelector(".calendar-column-more")?.textContent).toBe(more);
    expect(byId("calendar-page")?.getAttribute("data-view")).toBe(view);
    expect(host.querySelector("h1")?.textContent).toBe("Calendar");
  });

  it("reads the instants of the week it shows, in the viewer's zone, from the address", async () => {
    localStorage.setItem("shoutory.zone", "Asia/Riyadh");
    const { calls } = await openCalendar(WEEK);
    await waitForCards();
    const query = calendarCalls(calls)[0]?.query;
    // Sunday 29 November to Sunday 6 December in Riyadh, +03:00.
    expect([query?.get("from"), query?.get("to")]).toEqual(["2026-11-28T21:00:00Z", "2026-12-05T21:00:00Z"]);
  });

  it("moves to the next week on Next and keeps the view and date in the address", async () => {
    const { calls, router } = await openCalendar(WEEK);
    await waitForCards();
    const first = calendarCalls(calls).length;
    click(byId("calendar-next") as HTMLElement);
    await vi.waitFor(() => expect(calendarCalls(calls).length).toBe(first + 1));
    expect(router.state.location.search).toBe("?view=week&date=2026-12-09");
  });
});

describe("a zone this browser does not know", () => {
  it("opens the calendar of a workspace in it, and a post due in it reads in UTC and says so", async () => {
    forgetZone();
    localStorage.setItem("shoutory.zone", "Asia/Riyadh");
    await openCalendar(WEEK, () =>
      answerOf([item("a", "2026-12-02T09:00:00.000Z", "Morning launch", { due_tz: UNKNOWN })]),
    );
    await waitForCards();
    expect(byId("calendar-card")?.textContent).toContain("9:00 AM UTC");
  });
});

describe("what a calendar step asks the server", () => {
  const asked = () => vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url).replace(/\?.*/, ""));

  it.each([
    ["the next week", () => click(byId("calendar-next") as HTMLElement)],
    ["another view", () => click(byId("calendar-view-month") as HTMLElement)],
  ])("is one request, the calendar read, for %s", async (_title, step) => {
    const { calls } = await openCalendar(WEEK);
    await waitForCards();
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
    const before = calendarCalls(calls).length;
    vi.mocked(globalThis.fetch).mockClear();
    step();
    await vi.waitFor(() => expect(calendarCalls(calls).length).toBe(before + 1));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
    expect(asked()).toEqual([expect.stringMatching(/\/calendar$/)]);
  });
});

describe("what another workspace asks the server", () => {
  it("reads the session and the shell again on leaving a filtered page for it", async () => {
    const { router } = await openCalendar(WEEK);
    await waitForCards();
    vi.mocked(globalThis.fetch).mockClear();
    await act(async () => void (await router.navigate("/w/w2")));
    const asked = vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url).replace(/\?.*/, ""));
    expect(asked).toEqual(
      expect.arrayContaining(["/api/auth/get-session", "/api/v1/organizations", "/api/v1/workspaces"]),
    );
  });
});

describe("the Previous and Next buttons", () => {
  it.each(["calendar-previous", "calendar-next"])(
    "%s draws a hidden chevron that mirrors in right-to-left and keeps its name",
    async (id) => {
      await openCalendar(WEEK);
      await waitForCards();
      const button = byId(id) as HTMLElement;
      const chevron = button.querySelector("svg");
      expect(chevron?.getAttribute("aria-hidden")).toBe("true");
      expect(chevron?.getAttribute("class")).toContain("rtl:-scale-x-100");
      expect(button.getAttribute("aria-label")).toMatch(/^(Previous|Next)$/);
    },
  );

  it.each([
    ["calendar-previous", "Previous"],
    ["calendar-next", "Next"],
  ])("%s says %s in a tooltip under the keyboard", async (id, name) => {
    await openCalendar(WEEK);
    await waitForCards();
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      (byId(id) as HTMLElement).focus();
    });
    await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(name));
  });
});

describe("the week and the view the screen opens with", () => {
  const profile = (week: Record<string, unknown>) => () =>
    json({
      data: {
        id: "w1",
        organization_id: "o1",
        name: "Acme One",
        slug: "acme-one",
        colour: null,
        default_tz: "UTC",
        lateness_tolerance_minutes: 120,
        week_start: null,
        weekend_days: null,
        ...week,
      },
    });
  const fromOf = async (others: Parameters<typeof openCalendar>[2], user?: string) => {
    localStorage.setItem("shoutory.zone", "UTC");
    if (user !== undefined) localStorage.setItem("shoutory.week_start", user);
    const { calls } = await openCalendar(WEEK, undefined, others);
    await waitForCards();
    return calendarCalls(calls)[0]?.query.get("from");
  };

  it.each([
    ["the language's first day (Sunday) when the workspace sets none", {}, undefined, "2026-11-29T00:00:00Z"],
    [
      "the workspace's first day over the language's",
      { workspaceProfile: profile({ week_start: 1 }) },
      undefined,
      "2026-11-30T00:00:00Z",
    ],
    [
      "the person's own first day over the workspace's",
      { workspaceProfile: profile({ week_start: 1 }) },
      "2",
      "2026-12-01T00:00:00Z",
    ],
    [
      "the language's first day when the workspace read fails",
      { workspaceProfile: () => refusal("internal_error", 500) },
      undefined,
      "2026-11-29T00:00:00Z",
    ],
  ])("starts the week on %s", async (_name, others, user, from) => {
    expect(await fromOf(others, user)).toBe(from);
  });
});

describe("what the person chose shows on the screen", () => {
  it("writes the heading and the card times in the digits the person chose", async () => {
    localStorage.setItem("shoutory.digits", "arab");
    localStorage.setItem("shoutory.zone", "UTC");
    await openCalendar(WEEK);
    await waitForCards();
    expect(byId("calendar-heading")?.textContent).toMatch(/[٠-٩]/);
    expect(byId("calendar-heading")?.textContent).not.toMatch(/[0-9]/);
    expect(byId("card-time")?.textContent).toMatch(/[٠-٩]/);
  });

  it("opens in the stored view when the address names none, and stores a view the person picks", async () => {
    localStorage.setItem("shoutory.calendar_view", "month");
    await openCalendar("/w/w1/calendar?date=2026-12-02");
    await waitForCards();
    expect(byId("calendar-page")?.getAttribute("data-view")).toBe("month");
    click(byId("calendar-view-day") as HTMLElement);
    await vi.waitFor(() => expect(byId("calendar-page")?.getAttribute("data-view")).toBe("day"));
    expect(localStorage.getItem("shoutory.calendar_view")).toBe("day");
  });
});

describe("a late or failed read", () => {
  it("ignores the answer of a range the person has left", async () => {
    let release: (answer: Response) => void = () => undefined;
    const late = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { calls } = await openCalendar(WEEK, (call) =>
      call.query.get("from")?.startsWith("2026-11-29")
        ? late
        : answerOf([item("c", "2026-12-10T09:00:00.000Z", "Next week post")]),
    );
    click(byId("calendar-next") as HTMLElement);
    await vi.waitFor(() => expect(calendarCalls(calls).length).toBe(2));
    await vi.waitFor(() => expect(cardTexts()).toContain("Next week post"));
    await act(async () => {
      release(answerOf(SEEDED));
    });
    expect(cardTexts()).not.toContain("Morning launch");
  });
});

describe("a read that fails for a new range or workspace", () => {
  it("shows the error state, not the old week, when the read for the next week fails", async () => {
    localStorage.setItem("shoutory.zone", "UTC");
    const { calls } = await openCalendar(WEEK, (call) =>
      call.query.get("from")?.startsWith("2026-11-29") ? answerOf(SEEDED) : refusal("internal_error", 500),
    );
    await waitForCards();
    click(byId("calendar-next") as HTMLElement);
    await vi.waitFor(() => expect(calendarCalls(calls).length).toBe(2));
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        "We could not load the calendar",
      ),
    );
    expect(byId("calendar-as-of")).toBeNull();
  });

  it("shows only the error of the new workspace when its read fails with the old one's items loaded", async () => {
    const { router } = await openCalendar(WEEK);
    await waitForCards();
    await act(async () => void (await router.navigate("/w/w2/calendar?view=week&date=2026-12-02")));
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        "We could not load the calendar",
      ),
    );
    expect(cardTexts()).toEqual([]);
  });

  it("says what failed and retries on a server error", async () => {
    let attempts = 0;
    await openCalendar(WEEK, () => {
      attempts += 1;
      return attempts === 1 ? refusal("internal_error", 500) : answerOf(SEEDED);
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        "We could not load the calendar",
      ),
    );
    click(
      [...document.querySelectorAll<HTMLElement>("button")].find(
        (button) => button.textContent === "Retry",
      ) as HTMLElement,
    );
    await waitForCards();
  });
});
