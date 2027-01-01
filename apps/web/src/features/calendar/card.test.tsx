import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CalendarCard } from "./card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => document.body.replaceChildren());

// The excerpt and the label colour come from members and from the server's rows: the card shows the excerpt as text and a
// colour it does not know as the neutral one, and writes no member text into an attribute that the page reads as markup.
const item = (change: Record<string, unknown>) => ({
  variant_id: "variant-1",
  post_id: "post-1",
  channel_id: "channel-1",
  locale: null,
  due_at: "2026-12-01T09:00:00.000Z",
  local_due: "2026-12-01T10:00:00",
  due_tz: "Europe/Berlin",
  state: "scheduled",
  hold_reason: null,
  author_kind: "user",
  excerpt: "Plain words",
  labels: [],
  actions: [],
  move_reason: null,
  approval_covers: false,
  ...change,
});

function render(element: unknown) {
  i18n.load("en", {});
  i18n.activate("en");
  const host = document.body.appendChild(document.createElement("div"));
  act(() => createRoot(host).render(<I18nProvider i18n={i18n}>{element as never}</I18nProvider>));
  return host;
}

describe("the language of a target on the card", () => {
  it.each([
    ["ar", "ar"],
    ["fr-CA", "fr-CA"],
  ])("shows %s as the language tag", (locale, shown) => {
    const host = render(<CalendarCard item={item({ locale })} channel="Acme Page" />);
    expect(host.querySelector("[data-testid=target-locale]")?.textContent).toBe(shown);
  });

  it("shows no language for a target that has none", () => {
    const host = render(<CalendarCard item={item({ locale: null })} channel="Acme Page" />);
    expect(host.querySelector("[data-testid=target-locale]")).toBeNull();
  });
});

describe("the word of a waiting target on the card", () => {
  it.each([
    ["before its time", "2026-12-01T08:00:00.000Z", "Waiting for its time"],
    ["after its time passed", "2026-12-01T10:00:00.000Z", "Waiting its turn"],
    ["by a browser clock a little behind the server's", "2026-12-01T08:59:30.000Z", "Waiting its turn"],
  ])("read %s says %s", (_when, at, word) => {
    const host = render(<CalendarCard item={item({})} at={new Date(at)} />);
    expect(host.textContent).toContain(word);
  });
});

describe("a card whose channel has a newer change not sent yet", () => {
  it("says so", () => {
    const host = render(<CalendarCard item={item({ unscheduled_change: true })} channel="Acme Page" />);
    expect(host.textContent).toContain("A newer change is not scheduled yet");
  });
});

describe("the calendar card shows member text safely", () => {
  it.each([
    ["an image tag with a handler", '<img src="x" onerror="alert(1)">'],
    ["a script tag", "<script>alert(1)</script>"],
    ["a link with a script address", '<a href="javascript:alert(1)">open</a>'],
  ])("an excerpt with %s is shown as text and adds no element", (_label, excerpt) => {
    const host = render(<CalendarCard item={item({ excerpt })} />);
    expect(host.textContent).toContain(excerpt);
    expect(host.querySelector("img, script, a, [onerror]")).toBeNull();
  });

  it.each([
    ["a script address", "url(javascript:alert(1))"],
    ["a declaration that closes the style", "red; background: url(x)"],
    ["a colour name that is not a label colour", "chartreuse"],
    ["a hex value", "#ff0000"],
  ])(
    "a label colour that is %s shows the neutral stripe and reaches no style attribute",
    (_label, colour) => {
      const host = render(
        <CalendarCard item={item({ labels: [{ id: "label-1", name: "Launch", colour }] })} />,
      );
      const stripe = host.querySelector('[data-testid="card-label"]');
      expect(stripe?.getAttribute("data-colour")).toBe("grey");
      expect([...host.querySelectorAll("[style]")].map((node) => node.getAttribute("style"))).toEqual([]);
    },
  );

  it("a known label colour shows its own stripe", () => {
    const host = render(
      <CalendarCard item={item({ labels: [{ id: "label-1", name: "Launch", colour: "teal" }] })} />,
    );
    expect(host.querySelector('[data-testid="card-label"]')?.getAttribute("data-colour")).toBe("teal");
  });
});

// A timed event has the height of its time, and the card in it wraps what does not fit out of sight, so no line is
// cut. Only a browser has heights: here, that the card says so, and what comes first.
describe("a card in a time grid", () => {
  it("drops whole parts, keeping one line of text under the time", () => {
    const host = render(<CalendarCard item={item({})} channel="Acme Page" />);
    const card = host.querySelector('[data-testid="calendar-card"]') as HTMLElement;
    for (const part of ["flex-wrap", "content-start", "overflow-hidden", "min-h-0", "flex-1", "*:shrink-0"])
      expect(card.className).toContain(`in-[.calendar-timed]:${part}`);
    const label = host.querySelector('[data-testid="card-label"]');
    expect(label?.querySelector("p")?.className).toContain("in-[.calendar-timed]:line-clamp-1");
  });

  it("stands the channel before the text, as it is read, on the time's own line", () => {
    const host = render(<CalendarCard item={item({})} channel="Acme Page" />);
    const parts = [...host.querySelectorAll('[data-testid="card-time"], [data-testid="card-channel"], p')];
    expect(parts.slice(0, 3).map((part) => part.textContent)).toEqual([
      expect.stringContaining(":00"),
      "Acme Page",
      "Plain words",
    ]);
    expect(host.querySelector('[data-testid="calendar-card"]')?.innerHTML).not.toContain("order-");
    const channel = host.querySelector('[data-testid="card-channel"]');
    for (const part of ["min-w-0", "flex-1", "basis-0", "truncate"])
      expect(channel?.classList).toContain(`in-[.calendar-timed]:${part}`);
    expect(channel?.parentElement?.classList).toContain("in-[.calendar-timed]:flex-nowrap");
  });
});

describe("the times on a card", () => {
  const time = (host: HTMLElement) => host.querySelector('[data-testid="card-time"]')?.textContent ?? "";

  it.each([
    ["the post's zone differs from the viewer's", "UTC", ["10:00", "Berlin"]],
    ["the post's zone is the viewer's", "Europe/Berlin", ["10:00"]],
  ])("shows the post's time and zone when %s", (_name, viewer, parts) => {
    const host = render(<CalendarCard item={item({ due_tz: "Europe/Berlin" })} zone={viewer} />);
    for (const part of parts) expect(time(host)).toContain(part);
    expect(time(host).includes("Berlin")).toBe(viewer === "UTC");
  });

  it("writes the times in Arabic-Indic digits when the person chose them", () => {
    localStorage.setItem("shoutory.digits", "arab");
    const host = render(<CalendarCard item={item({})} zone="UTC" />);
    expect(time(host)).toMatch(/[٠-٩]/);
    expect(time(host)).not.toMatch(/[0-9]/);
    localStorage.clear();
  });
});
