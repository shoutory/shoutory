import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { SearchBox } from "./search-box";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

function draw(initial: string) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() =>
    root?.render(
      <SearchBox
        label="Search"
        clearLabel="Clear the search"
        submitLabel="Go"
        testId="q"
        initial={initial}
        onSearch={() => undefined}
      />,
    ),
  );
  const clear = () => host.querySelector<HTMLButtonElement>('[data-testid="q-clear"]');
  const field = () => host.querySelector<HTMLInputElement>('[data-testid="q"]') as HTMLInputElement;
  return { clear, field };
}

describe("the clear cross of a search box", () => {
  it("is not there while the box is empty", () => {
    expect(draw("").clear()).toBeNull();
  });

  it("is there with words to clear, and goes once they are cleared", () => {
    const { clear, field } = draw("beach");
    act(() => field().focus());
    act(() => clear()?.click());
    expect(field().value).toBe("");
    expect(clear()).toBeNull();
    expect(document.activeElement).toBe(field());
  });
});
