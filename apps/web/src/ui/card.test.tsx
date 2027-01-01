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

describe("the card", () => {
  it("has a bounded width, so that short content does not run across a wide screen", () => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root?.render(<Card data-testid="card">Words</Card>));
    const card = host.querySelector('[data-testid="card"]');
    expect([...(card?.classList ?? [])].some((name) => name.startsWith("max-w-"))).toBe(true);
    expect(card?.textContent).toBe("Words");
  });
});
