import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Card, CardActions, CardGrid, CardTitle } from "./card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

const draw = (element: React.ReactElement) => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root?.render(element));
  return host.firstElementChild as HTMLElement;
};

describe("the card", () => {
  it.each(["li", "section", "article"] as const)("can be the %s that its place asks for", (as) => {
    expect(draw(<Card as={as}>Words</Card>).tagName).toBe(as.toUpperCase());
  });

  it("has the radius, padding and room between its parts of every card, and no shadow", () => {
    const card = draw(<Card>Words</Card>);
    const shape = ["flex", "flex-col", "gap-3", "rounded-lg", "border", "border-border", "p-4", "md:p-5"];
    for (const name of shape) expect(card.classList).toContain(name);
    expect(card.className).not.toContain("shadow");
    expect(card.className).not.toContain("hover:");
  });

  it("lays its parts in a row where it is asked to", () => {
    const card = draw(<Card row>Words</Card>);
    expect([...card.classList].filter((name) => /^flex/.test(name))).toEqual(["flex", "flex-wrap"]);
  });

  it("answers the pointer where it opens something", () => {
    const card = draw(<Card opens>Words</Card>);
    for (const name of ["hover:border-border-control", "transition-colors", "duration-100"])
      expect(card.classList).toContain(name);
  });

  it("is as wide as its place when it holds a table", () => {
    const card = draw(<Card wide>Words</Card>);
    expect([...card.classList].some((name) => name.startsWith("max-w-"))).toBe(false);
  });

  it("has a bounded width, so that short content does not run across a wide screen", () => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root?.render(<Card data-testid="card">Words</Card>));
    const card = host.querySelector('[data-testid="card"]');
    expect([...(card?.classList ?? [])].some((name) => name.startsWith("max-w-"))).toBe(true);
    expect(card?.textContent).toBe("Words");
  });
});

describe("a card's title", () => {
  it.each(["h2", "h3"] as const)("is a %s at 16 px and 600", (as) => {
    const title = draw(<CardTitle as={as}>Name</CardTitle>);
    expect(title.tagName).toBe(as.toUpperCase());
    for (const name of ["text-md", "font-semibold"]) expect(title.classList).toContain(name);
  });
});

describe("a grid of cards", () => {
  it("fills the width with columns of at least 18rem, whose cards stand as tall as their row", () => {
    const grid = draw(
      <CardGrid>
        <Card as="li">One</Card>
      </CardGrid>,
    );
    expect(grid.tagName).toBe("UL");
    expect(grid.classList).toContain("grid");
    expect(grid.classList).toContain("grid-cols-[repeat(auto-fill,minmax(min(18rem,100%),1fr))]");
    expect(grid.className).not.toContain("items-");
  });
});

describe("a card's actions", () => {
  const actions = (pressed: (id: string) => void, count: number) =>
    ["edit", "archive", "delete"].slice(0, count).map((id) => ({
      id,
      label: id,
      testId: `thing-${id}`,
      danger: id === "delete",
      onAction: () => pressed(id),
    }));
  const inProvider = (element: React.ReactElement) => {
    i18n.loadAndActivate({ locale: "en", messages: {} });
    return draw(<I18nProvider i18n={i18n}>{element}</I18nProvider>);
  };

  it("shows one, and holds the others in a menu named by the card", async () => {
    const pressed = vi.fn();
    const shown = inProvider(<CardActions name="Launch" actions={actions(pressed, 3)} />);
    expect([...shown.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "edit",
      "Actions Launch",
    ]);
    const opener = shown.querySelector('[data-testid="action-menu"]') as HTMLElement;
    expect(opener.querySelector('svg[data-icon="more"]')).not.toBeNull();
    act(() => opener.click());
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map((item) => [item.textContent, item.dataset.testid])).toEqual([
      ["archive", "thing-archive"],
      ["delete", "thing-delete"],
    ]);
    expect(items[1]?.classList).toContain("text-danger");
    act(() => items[0]?.click());
    expect(pressed.mock.calls).toEqual([["archive"]]);
  });

  it("has no menu for a single action", () => {
    const shown = inProvider(<CardActions name="Launch" actions={actions(vi.fn(), 1)} />);
    expect(shown.querySelector('[data-testid="action-menu"]')).toBeNull();
  });
});
