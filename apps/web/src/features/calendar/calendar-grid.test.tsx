import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CalendarGrid, type GridProps } from "./calendar-grid";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => document.body.replaceChildren());

function mount(over: Partial<GridProps>) {
  i18n.load("en", {});
  i18n.activate("en");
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
