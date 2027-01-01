import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../../i18n/i18n";
import { CalendarGrid, type GridProps } from "./calendar-grid";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => document.body.replaceChildren());

function mount(over: Partial<GridProps>, locale: "en" | "ar" = "en") {
  // An Arabic test loads its catalog first.
  if (locale === "en") {
    i18n.load("en", {});
    i18n.activate("en");
  }
  const host = document.body.appendChild(document.createElement("div"));
  const props: GridProps = {
    view: "month",
    date: "2026-12-02",
    zone: "UTC",
    tag: "en-u-nu-latn-ca-gregory",
    direction: "ltr",
    firstDay: 1,
    weekend: [6, 7],
    events: [{ id: "a", title: "Morning launch", start: "2026-12-02T09:00:00.000Z" }],
    card: () => <span data-testid="seeded">card</span>,
    onOpen: () => undefined,
    ...over,
  };
  act(() =>
    createRoot(host).render(
      <I18nProvider i18n={i18n}>
        <CalendarGrid {...props} />
      </I18nProvider>,
    ),
  );
  return host;
}

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
// The weekday that comes first in the grid's own text, which is its first column.
const firstColumn = (host: HTMLElement) =>
  [...DAYS].sort((a, b) => (host.textContent ?? "").indexOf(a) - (host.textContent ?? "").indexOf(b))[0];

describe("the grid as a region", () => {
  it("is a named region a keyboard can scroll, and the library is not given a height of its own to scroll in", async () => {
    const host = mount({});
    await vi.waitFor(() => expect(host.querySelector('[data-testid="seeded"]')).not.toBeNull());
    const region = host.querySelector<HTMLElement>('[data-testid="calendar-grid"]');
    // A section with a name is a region.
    expect(region?.tagName).toBe("SECTION");
    expect(region?.getAttribute("aria-label")).toBeTruthy();
    expect(region?.getAttribute("tabindex")).toBe("0");
    expect(region?.className).not.toMatch(/\bh-\[|\bmin-h-/);
  });
});

describe("the day on a phone", () => {
  // A time grid with no height of its own starts at midnight; the list starts at the first post.
  it("is a list, so it opens on the first post and not at midnight", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query.includes("max-width"),
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as never,
    );
    const host = mount({ view: "day" });
    await vi.waitFor(() => expect(host.querySelector('[data-testid="seeded"]')).not.toBeNull());
    expect(host.textContent).not.toMatch(/12\s?a\.?m|00:00/i);
    vi.restoreAllMocks();
  });
});

describe("what reaches the grid", () => {
  it.each([
    [1, "Mon"],
    [6, "Sat"],
    [7, "Sun"],
  ])("starts the week on ISO weekday %i, so %s is the first column", async (firstDay, day) => {
    const host = mount({ firstDay });
    await vi.waitFor(() => expect(host.querySelector('[data-testid="seeded"]')).not.toBeNull());
    expect(firstColumn(host)).toBe(day);
  });

  it.each([
    [[6, 7], true],
    [[], false],
  ])("marks the weekend days %j in the cells: %s", async (weekend, marked) => {
    const host = mount({ weekend });
    await vi.waitFor(() => expect(host.querySelector('[data-testid="seeded"]')).not.toBeNull());
    expect(host.querySelector(".calendar-weekend") !== null).toBe(marked);
  });

  it.each(["month", "week", "day", "list"] as const)(
    "draws the card of an event in the %s view",
    async (view) => {
      const host = mount({ view });
      await vi.waitFor(() => expect(host.querySelector('[data-testid="seeded"]')).not.toBeNull());
    },
  );
});

const AT_ONE_TIME = ["a", "b", "c"].map((id) => ({
  id,
  title: id,
  start: "2026-12-02T09:00:00.000Z",
  end: "2026-12-02T10:00:00.000Z",
}));
// Its size is a rule of calendar.css: the library's own unlayered rules beat a utility class.
const TARGET = "calendar-target";
const cards = (root: ParentNode) => root.querySelectorAll('[data-testid="seeded"]').length;
const press = (target: EventTarget, key: string) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });

describe("posts at one time in the week", () => {
  it.each([
    ["en", "en-u-nu-latn-ca-gregory", "+2", "Show 2 more posts", "Close"],
    ["ar", "ar-u-nu-arab-ca-gregory", "+٢", "عرض منشورَين آخرَين", "إغلاق"],
  ] as const)(
    "shows one card and the other two behind a named link, in %s",
    async (locale, tag, shown, hint, close) => {
      if (locale === "ar") await act(() => activateLocale("ar"));
      const host = mount({ view: "week", events: AT_ONE_TIME, tag }, locale);
      await vi.waitFor(() => expect(cards(host)).toBe(1));
      const more = host.querySelector<HTMLElement>('[role="button"][aria-haspopup="dialog"]');
      expect(more?.textContent).toBe(shown);
      expect(more?.getAttribute("title")).toBe(hint);
      expect(more?.getAttribute("tabindex")).toBe("0");
      expect(more?.className.split(" ")).toContain(TARGET);
      // The mark by which calendar.css ends the day's cards where the link starts.
      expect(more?.className.split(" ")).toContain("calendar-column-more");

      await press(more as HTMLElement, "Enter");
      const dialog = await vi.waitFor(() => {
        const found = document.querySelector('[role="dialog"]');
        expect(found).not.toBeNull();
        return found as HTMLElement;
      });
      expect(cards(dialog)).toBe(2);
      const button = dialog.querySelector(`button[aria-label="${close}"]`);
      expect(button?.className.split(" ")).toContain(TARGET);
      // The theme places the button; ours only adds to its classes.
      expect(button?.className).toMatch(/\bfc-classic-/);
      await press(document, "Escape");
      await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    },
  );

  it("shows every one of them in the day view", async () => {
    const host = mount({ view: "day", events: AT_ONE_TIME });
    await vi.waitFor(() => expect(cards(host)).toBe(3));
    expect(host.querySelector('[role="button"][aria-haspopup="dialog"]')).toBeNull();
  });
});
