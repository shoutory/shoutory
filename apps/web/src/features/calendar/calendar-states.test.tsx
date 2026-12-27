import { afterEach, describe, expect, it, vi } from "vitest";
import { channelPage, channelRow, click, closeApp, pick, refusal, roleOf } from "../../../test/support/app";
import {
  answerOf,
  CHANNEL,
  cardTexts,
  item,
  openCalendar,
  SEEDED,
  waitForCards,
} from "../../../test/support/calendar-api";
import { byId } from "../../../test/support/composer-api";

// What the screen shows besides the grid: loading, empty, error, forbidden, a cut-short answer, a viewer, the cards of a
// channel that must be connected again or a post that needs a person, empty slots in the past, and the filters.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const WEEK = "/w/w1/calendar?view=week&date=2026-12-02";
const text = () => document.body.textContent ?? "";
const linkTo = (testId: string) => byId(testId)?.getAttribute("href");

describe("the states of the calendar", () => {
  it("is busy while the first read is out", async () => {
    await openCalendar(WEEK, () => new Promise<Response>(() => undefined));
    expect(document.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
    expect(byId("calendar-grid")).toBeNull();
  });

  it("invites the first post when nothing is scheduled, and says nothing of a filter", async () => {
    await openCalendar(WEEK, () => answerOf([]));
    await vi.waitFor(() => expect(text()).toContain("Nothing is scheduled for these days"));
    expect(byId("calendar-empty-new")).not.toBeNull();
  });

  it("links the empty calendar to the queues screen for a member who may create queues", async () => {
    await openCalendar(WEEK, () => answerOf([]));
    await vi.waitFor(() => expect(byId("calendar-empty-queues")).not.toBeNull());
    expect(byId("calendar-empty-queues")?.getAttribute("href")).toMatch(/\/queues$/);
  });

  it("offers a viewer no new post and no queue link", async () => {
    await openCalendar(WEEK, () => answerOf([]), { workspaces: roleOf("viewer") });
    await vi.waitFor(() => expect(text()).toContain("Nothing is scheduled for these days"));
    expect(byId("calendar-empty-new")).toBeNull();
    expect(byId("calendar-empty-queues")).toBeNull();
    expect(byId("calendar-slot-actions")).toBeNull();
  });

  it("says no post matches the filters, and Clear filters empties them from the address", async () => {
    const { router } = await openCalendar(`${WEEK}&status=draft`, () => answerOf([]));
    await vi.waitFor(() => expect(text()).toContain("No posts match these filters"));
    click(
      [...document.querySelectorAll<HTMLElement>("button")].find(
        (button) => button.textContent === "Clear filters",
      ) as HTMLElement,
    );
    await vi.waitFor(() => expect(router.state.location.search).not.toContain("status"));
  });

  it("draws no grid under an error, since there is nothing to put in it", async () => {
    await openCalendar(WEEK, () => refusal("internal_error", 500));
    await vi.waitFor(() => expect(text()).toContain("We could not load the calendar"));
    expect(byId("calendar-grid")).toBeNull();
  });

  it("says a role without posts cannot see the calendar, with no retry", async () => {
    await openCalendar(WEEK, () => refusal("forbidden", 403));
    await vi.waitFor(() => expect(text()).toContain("You cannot see this calendar"));
    expect(byId("calendar-grid")).toBeNull();
    expect([...document.querySelectorAll("button")].some((button) => button.textContent === "Retry")).toBe(
      false,
    );
  });

  it("warns that only part of the range is shown when the answer was cut short", async () => {
    await openCalendar(WEEK, () => answerOf(SEEDED, true));
    await waitForCards();
    expect(text()).toContain("Only the first 1000 posts of these days are shown");
  });
});

describe("what the calendar shows while the first read is out", () => {
  it.each([
    ["month", 42],
    ["week", 49],
    ["day", 5],
    ["list", 5],
  ])("draws the shape of the %s view: %i blocks", async (view, expected) => {
    await openCalendar(
      `/w/w1/calendar?view=${view}&date=2026-12-02`,
      () => new Promise<Response>(() => undefined),
    );
    const wrapper = await vi.waitFor(() => {
      const found = document.querySelector('[role="status"][aria-busy="true"] > [aria-hidden="true"]');
      expect(found).not.toBeNull();
      return found as Element;
    });
    const blocks = [...wrapper.querySelectorAll("*")].filter((block) => block.children.length === 0);
    expect(blocks).toHaveLength(expected);
  });
});

describe("the grid after the first read", () => {
  it("is drawn when the posts have arrived, and the busy region leaves only then", async () => {
    await openCalendar(WEEK);
    await waitForCards();
    await vi.waitFor(() => expect(document.querySelector('[role="status"][aria-busy="true"]')).toBeNull());
    expect(byId("calendar-grid")).not.toBeNull();
  });
});

const DAY_VIEW = "/w/w1/calendar?view=day&date=2026-12-02";

describe("the day on a small screen", () => {
  it.each([
    ["narrow", true],
    ["wide", false],
  ])("draws a %s day view as the matching shape", async (_title, narrow) => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: narrow && query.includes("max-width"),
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
    await openCalendar(DAY_VIEW);
    await waitForCards();
    // Only the time grid has a header cell for each row of hours; the list has none.
    expect(byId("calendar-grid")?.querySelector('[role="rowheader"]') === null).toBe(narrow);
  });

  it("names the timed part of the day in the reader's language", async () => {
    await openCalendar(DAY_VIEW, () => answerOf(SEEDED), {}, "ar");
    await waitForCards();
    expect(byId("calendar-grid")?.textContent).toContain("بمواعيد محددة");
    expect(byId("calendar-grid")?.textContent).not.toContain("Timed");
  });
});

describe("the cards", () => {
  it("shows a channel that must be connected again, and rings a post that needs a person", async () => {
    await openCalendar(
      WEEK,
      () => answerOf([item("a", "2026-12-02T09:00:00.000Z", "Morning launch", { state: "needs_human" })]),
      {
        channelList: () =>
          channelPage([
            channelRow({ id: CHANNEL, connection_state: "needs_reconnect", actions: ["reconnect"] }),
          ]),
      },
    );
    await waitForCards();
    const card = byId("calendar-card") as HTMLElement;
    expect(card.className).toContain("ring-attention");
    expect(card.textContent).toContain("Reconnect the channel");
  });

  it.each([
    ["published", 0],
    ["failed", 0],
    ["missed", 0],
    ["scheduled", 1],
    ["blocked_reconnect", 1],
  ])("asks for the reconnection on a %s post only while it has yet to go out", async (state, asked) => {
    const broken = channelRow({ id: CHANNEL, connection_state: "needs_reconnect", actions: ["reconnect"] });
    await openCalendar(
      WEEK,
      () => answerOf([item("a", "2026-12-02T09:00:00.000Z", "Morning launch", { state })]),
      { channelList: () => channelPage([broken]) },
    );
    await waitForCards();
    expect(document.querySelectorAll('[data-testid="card-plug"]')).toHaveLength(asked);
  });

  it("strikes a missed post through and says it was missed in words", async () => {
    await openCalendar(WEEK, () =>
      answerOf([item("a", "2026-12-02T09:00:00.000Z", "Morning launch", { state: "missed" })]),
    );
    await waitForCards();
    const card = byId("calendar-card") as HTMLElement;
    expect(card.querySelector("p.line-through")?.textContent).toBe("Morning launch");
    expect(card.textContent?.toLowerCase()).toContain("missed");
  });
});

describe("the empty slots and the filters", () => {
  it.each([
    ["a day that has passed", "2020-01-01", false],
    ["a day to come", "2099-01-01", true],
  ])("links to the composer for %s %s a time", async (_name, date, timed) => {
    await openCalendar(`/w/w1/calendar?view=day&date=${date}`);
    await vi.waitFor(() => expect(byId("calendar-new-here")).not.toBeNull());
    const href = linkTo("calendar-new-here") ?? "";
    expect(href.startsWith("/w/w1/posts/new")).toBe(true);
    expect(href.includes("?date=")).toBe(timed);
    expect(linkTo("calendar-add-slot")).toBe("/w/w1/queues");
  });

  it("sends the chosen status as its states and keeps it in the address", async () => {
    const { calls, router } = await openCalendar(WEEK);
    await waitForCards();
    pick(document.body, "Status", "Draft");
    await vi.waitFor(() => expect(calls.at(-1)?.query.get("states")).toBe("draft"));
    expect(router.state.location.search).toContain("status=draft");
  });

  it.each([
    ["more than one kind of author", ["user", "service"], null, true],
    ["one kind of author", ["user"], null, false],
    ["one kind but a kind chosen", ["service"], "service", true],
  ])("shows the author choice for %s: %s", async (_name, kinds, chosen, shown) => {
    const items = kinds.map((kind, at) =>
      item(`k${at}`, "2026-12-02T09:00:00.000Z", `Post ${at}`, { author_kind: kind }),
    );
    await openCalendar(`${WEEK}${chosen === null ? "" : `&kind=${chosen}`}`, () => answerOf(items));
    await vi.waitFor(() => expect(cardTexts().length).toBeGreaterThan(0));
    expect(byId("calendar-filter-author") !== null).toBe(shown);
  });
});

describe("member text on the screen", () => {
  it.each([
    ["an image tag with a handler", '<img src="x" onerror="alert(1)">'],
    ["a script tag", "<script>alert(1)</script>"],
  ])("shows an excerpt with %s as text and draws no element from it", async (_name, excerpt) => {
    await openCalendar(WEEK, () => answerOf([item("a", "2026-12-02T09:00:00.000Z", excerpt)]));
    await vi.waitFor(() => expect(cardTexts()).toContain(excerpt));
    expect(document.querySelector('[data-testid="calendar-grid"] :is(img, script, [onerror])')).toBeNull();
  });

  it.each([["#ff0000"], ["url(javascript:alert(1))"], ["chartreuse"]])(
    "gives a label colour %s to no style, class or attribute of the grid",
    async (colour) => {
      const labels = [{ id: "l", name: "Launch", colour }];
      await openCalendar(WEEK, () => answerOf([item("a", "2026-12-02T09:00:00.000Z", "Plain", { labels })]));
      await vi.waitFor(() => expect(cardTexts()).toContain("Plain"));
      expect(byId("card-label")?.getAttribute("data-colour")).toBe("grey");
      expect(byId("calendar-grid")?.outerHTML).not.toContain(colour);
    },
  );
});
