import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, mount } from "../../test/support/app";
import { EmptyState } from "./empty-state";

afterEach(closeApp);

describe("the look of an empty state", () => {
  it.each([
    ["first-use", "empty"],
    ["filtered-out", "nothing-found"],
    ["cleared", "done"],
  ] as const)("centres the %s state, with its mark at 24 px over a title at 18 px and 600", (kind, mark) => {
    const host = mount(<EmptyState kind={kind} title="Nothing here" />);
    const state = host.querySelector(`[data-kind="${kind}"]`) as HTMLElement;
    for (const part of ["mx-auto", "max-w-lg", "items-center", "text-center", "py-12"])
      expect(state.classList).toContain(part);
    const drawn = state.firstElementChild?.querySelector("svg") ?? state.querySelector("svg");
    expect([drawn?.getAttribute("data-icon"), drawn?.getAttribute("width")]).toEqual([mark, "24"]);
    for (const part of ["text-lg", "font-semibold"])
      expect(state.querySelector("h2")?.classList).toContain(part);
  });
});

describe("EmptyState", () => {
  it.each([
    ["first-use", ["Create a workspace"]],
    ["filtered-out", ["Clear filters"]],
    ["cleared", []],
  ] as const)("the %s kind shows the buttons %j", (kind, expected) => {
    const onPress = vi.fn();
    const host = mount(
      <EmptyState
        kind={kind}
        title="Nothing here"
        {...(kind === "first-use" ? { action: { label: "Create a workspace", onPress } } : {})}
        {...(kind === "filtered-out" ? { onClearFilters: onPress } : {})}
      />,
    );
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual(expected);
    if (expected.length > 0) {
      act(() => host.querySelector("button")?.click());
      expect(onPress).toHaveBeenCalledTimes(1);
    }
  });
});
