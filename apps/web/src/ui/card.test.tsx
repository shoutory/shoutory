import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { Card } from "./card";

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
