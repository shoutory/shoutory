import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  byText,
  callsTo,
  click,
  closeApp,
  json,
  openApp,
  refusal,
  settle,
  stubApi,
} from "../../../test/support/app";

// The page takes its day from the Temporal clock, which a fake Date does not reach, so the day is the test's own: a
// Wednesday, whose week is the same in every zone, and the items sit on it. No test depends on the day it runs.
const TODAY = "2026-12-02";
vi.mock("../calendar/calendar-dates", async (original) => ({
  ...(await original<typeof import("../calendar/calendar-dates")>()),
  todayIn: () => TODAY,
}));
afterEach(closeApp);
// The route loads the page on first use; loading it first keeps a slow first import out of the waits.
beforeAll(() => import("./share-calendar"));

const TOKEN = `${"a".repeat(42)}A`;
const LINK = `/share/calendar#token=${TOKEN}`;
const openButton = (host: HTMLElement) => byText(host, "button", "Open the calendar");
const window = { from: "2026-01-01T00:00:00.000Z", to: "2026-01-09T00:00:00.000Z" };
const item = (over: Record<string, unknown> = {}) => ({
  ref: 1,
  local_due: `${TODAY}T10:00`,
  due_tz: "Europe/Berlin",
  status: "scheduled",
  excerpt: "A shared excerpt",
  channel_name: "Company page",
  ...over,
});

describe("the shared calendar page", () => {
  it("offers one open button, removes the token from the address and shows the calendar after the open", async () => {
    const stub = stubApi({
      shareCalendar: () => json({ data: { items: [item()], truncated: false, window } }),
    });
    const { host, router } = await openApp(LINK);
    expect(router.state.location.hash).toBe("");
    expect(stub.mock.calls.every(([url]) => !url.includes(TOKEN))).toBe(true);
    expect(callsTo(stub, "GET", "/api/share/calendar")).toHaveLength(0);
    click(openButton(host));
    await settle();
    expect(JSON.parse(String(callsTo(stub, "POST", "/api/share/open")[0]?.[1]?.body))).toEqual({
      token: TOKEN,
      kind: "calendar",
      nonce: "nonce-1",
      remember: false,
    });
    expect(host.textContent).toContain("Company page");
    expect(host.textContent).toContain("A shared excerpt");
    expect(host.textContent).toContain("Scheduled");
  });

  it.each(["Previous", "Next"])(
    "draws a hidden chevron on %s that mirrors in right-to-left and keeps its name",
    async (name) => {
      stubApi({ shareCalendar: () => json({ data: { items: [item()], truncated: false, window } }) });
      const { host } = await openApp(LINK);
      click(openButton(host));
      await settle();
      const button = host.querySelector(`button[aria-label="${name}"]`);
      const chevron = button?.querySelector("svg");
      expect(chevron?.getAttribute("aria-hidden")).toBe("true");
      expect(chevron?.getAttribute("class")).toContain("rtl:-scale-x-100");
    },
  );
});

describe("the shared calendar page: what it draws", () => {
  it("draws no draggable event and no way to edit", async () => {
    stubApi({ shareCalendar: () => json({ data: { items: [item()], truncated: false, window } }) });
    const { host } = await openApp("/share/calendar");
    await settle();
    expect(host.querySelector(".fc-event-draggable")).toBeNull();
    expect(host.querySelector('[data-testid="calendar-new-here"]')).toBeNull();
    expect(host.querySelector('[data-testid="share-truncated"]')).toBeNull();
  });

  it.each([
    ["at ten in the morning", "T10:00"],
    ["twenty minutes before midnight, which an hour would carry into the next day", "T23:20"],
  ])("draws a post due %s once", async (_name, time) => {
    stubApi({
      shareCalendar: () =>
        json({ data: { items: [item({ local_due: `${TODAY}${time}` })], truncated: false, window } }),
    });
    const { host } = await openApp("/share/calendar");
    await settle();
    expect(host.querySelectorAll('[data-testid="share-card"]')).toHaveLength(1);
  });

  it("says when only the first posts of the period are shown", async () => {
    stubApi({ shareCalendar: () => json({ data: { items: [item()], truncated: true, window } }) });
    const { host } = await openApp("/share/calendar");
    await settle();
    expect(host.textContent).toContain("Only the first 1000 posts of this period are shown.");
    const grid = host.querySelector('[data-testid="calendar-grid"]') as Node;
    const note = host.querySelector('[data-testid="share-truncated"]') as Node;
    expect(grid.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says a calendar with nothing planned is empty", async () => {
    stubApi();
    const { host } = await openApp("/share/calendar");
    await settle();
    expect(host.textContent).toContain("No posts are planned in this period");
  });
});

describe("the shared calendar page: links that cannot be used", () => {
  it.each([
    ["dead", "This link no longer works here."],
    ["consumed", "This link was already opened on another device."],
    ["unavailable", "This link is not available right now."],
  ])("a %s open answers its one text and no action", async (state, words) => {
    stubApi({ shareOpen: () => json({ data: { state } }) });
    const { host } = await openApp(LINK);
    click(openButton(host));
    await settle();
    expect(host.textContent).toContain(words);
    expect(() => openButton(host)).toThrow();
  });

  it("a session that ended while reading shows the one dead text", async () => {
    stubApi({ shareCalendar: () => refusal("unauthenticated", 401) });
    const { host } = await openApp("/share/calendar");
    await settle();
    expect(host.textContent).toContain("This link no longer works here.");
  });

  it("a failed read says it could not load and offers a retry", async () => {
    let working = false;
    stubApi({
      shareCalendar: () =>
        working
          ? json({ data: { items: [], truncated: false, window } })
          : refusal("service_unavailable", 503),
    });
    const { host } = await openApp("/share/calendar");
    await settle();
    expect(host.textContent).toContain("We could not load this page. Try again.");
    working = true;
    click(byText(host, "button", "Try again"));
    await settle();
    expect(host.textContent).not.toContain("We could not load this page");
  });
});
