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

  it("marks the events of a time grid, whose cards have a height to keep to", async () => {
    const host = mount({ view: "week" });
    await vi.waitFor(() =>
      expect(host.querySelector('.calendar-timed [data-testid="seeded"]')).not.toBeNull(),
    );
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

describe("where a day or week grid opens", () => {
  const post = (id: string, start: string) => ({ id, title: id, start });
  it.each([
    [
      "week",
      "at the earliest post of the week",
      [post("a", "2026-12-02T14:40:00Z"), post("b", "2026-12-03T11:00:00Z")],
      660,
    ],
    ["day", "at the row of the day's post", [post("a", "2026-12-02T14:40:00Z")], 870],
    ["week", "at the start of the working day with no post", [], 480],
    [
      "day",
      "at the start of the working day when the post is on another day",
      [post("a", "2026-12-05T03:00:00Z")],
      480,
    ],
  ] as const)("opens the %s %s", async (view, _name, events, minute) => {
    // Each row of the grid stands where its time of day says.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const [hour, min] = (this.getAttribute("data-time") ?? "0:0").split(":").map(Number);
      return { top: (hour ?? 0) * 60 + (min ?? 0) } as DOMRect;
    });
    const host = mount({ view, events: [...events] });
    const region = host.querySelector<HTMLElement>('[data-testid="calendar-grid"]');
    await vi.waitFor(() => expect(region?.scrollTop).toBe(minute));
    expect(region?.className).toContain("max-h-");
    vi.restoreAllMocks();
  });

  // The library draws the rows first and gives them their height a few frames later: until then only a row that holds
  // an hour's label is tall.
  it("waits for the rows to have their height", async () => {
    let frames = 0;
    const count = () => {
      frames += 1;
      if (frames < 10) requestAnimationFrame(count);
    };
    requestAnimationFrame(count);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const [hour = 0, min = 0] = (this.getAttribute("data-time") ?? "0:0").split(":").map(Number);
      const drawn = frames < 10 ? hour * 26 + (min > 0 ? 25 : 0) : ((hour * 60 + min) / 30) * 25;
      return { top: drawn } as DOMRect;
    });
    const host = mount({ view: "day", events: [post("a", "2026-12-02T10:00:00Z")] });
    const region = host.querySelector<HTMLElement>('[data-testid="calendar-grid"]');
    await vi.waitFor(() => expect(region?.scrollTop).toBeGreaterThan(0));
    expect(region?.scrollTop).toBe(500);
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
