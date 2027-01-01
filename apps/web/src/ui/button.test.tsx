import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "./button";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

function render(element: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root?.render(element));
  const button = host.querySelector("button");
  if (!button) throw new Error("no button rendered");
  return button;
}

const key = (button: HTMLElement, type: "keydown" | "keyup", name: string) =>
  act(() => {
    button.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true }));
  });

describe("the width of a Button", () => {
  // A column stretches what has no width of its own.
  it.each([
    ["a button", <Button key="b">Check now</Button>],
    [
      "a submit",
      <Button key="s" type="submit">
        Delete workspace
      </Button>,
    ],
  ])("is its own, for %s", (_what, element) => {
    expect([...render(element).classList]).toContain("w-fit");
  });
});

describe("the Button while aria-disabled is set", () => {
  it("stays focusable, is not natively disabled and links its reason", () => {
    const button = render(
      <Button aria-disabled reason="Pick a date first" onPress={() => undefined}>
        Save
      </Button>,
    );
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.disabled).toBe(false);
    act(() => button.focus());
    expect(document.activeElement).toBe(button);
    const reasonId = button.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(reasonId)?.textContent).toBe("Pick a date first");
  });

  it.each([
    ["a click", (b: HTMLElement) => act(() => b.click())],
    [
      "the Enter key",
      (b: HTMLElement) => {
        key(b, "keydown", "Enter");
        key(b, "keyup", "Enter");
      },
    ],
    [
      "the Space key",
      (b: HTMLElement) => {
        key(b, "keydown", " ");
        key(b, "keyup", " ");
      },
    ],
  ])("%s never calls onPress", (_name, press) => {
    const onPress = vi.fn();
    const button = render(
      <Button aria-disabled reason="Pick a date first" onPress={onPress}>
        Save
      </Button>,
    );
    press(button);
    expect(onPress).not.toHaveBeenCalled();
  });
});

describe("the Button's handlers", () => {
  it.each(["onPressStart", "onPressEnd", "onPressUp", "onPressChange", "onClick", "onKeyDown", "onKeyUp"])(
    "%s of the caller never runs",
    (name) => {
      const handler = vi.fn();
      const handlers = { [name]: handler };
      const button = render(
        <Button aria-disabled reason="Pick a date first" {...handlers}>
          Save
        </Button>,
      );
      act(() => button.click());
      for (const pressed of ["Enter", " "]) {
        key(button, "keydown", pressed);
        key(button, "keyup", pressed);
      }
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it("an available Button calls onPress on a click", () => {
    const onPress = vi.fn();
    const button = render(<Button onPress={onPress}>Save</Button>);
    act(() => button.click());
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe("the Button while it is busy", () => {
  it.each(["onPress", "onClick", "onKeyDown", "onKeyUp"])("%s of the caller never runs", (name) => {
    const handler = vi.fn();
    const handlers = { [name]: handler };
    const button = render(
      <Button busy {...handlers}>
        Save
      </Button>,
    );
    act(() => button.focus());
    act(() => button.click());
    for (const pressed of ["Enter", " "]) {
      key(button, "keydown", pressed);
      key(button, "keyup", pressed);
    }
    expect(handler).not.toHaveBeenCalled();
    expect([document.activeElement === button, button.disabled, button.getAttribute("aria-busy")]).toEqual([
      true,
      false,
      "true",
    ]);
  });
});

const has = (button: HTMLElement, ...classes: string[]) =>
  classes.filter((name) => button.classList.contains(name));

describe("the Button's ranks", () => {
  it.each([
    ["with no rank is quiet", {}, "bg-surface", "text-text"],
    ["of a form's submit is primary", { type: "submit" as const }, "bg-primary", "text-on-primary"],
    ["primary", { rank: "primary" as const }, "bg-primary", "text-on-primary"],
    ["danger", { rank: "danger" as const }, "bg-danger", "text-on-danger"],
    ["a quiet submit", { type: "submit" as const, rank: "quiet" as const }, "bg-surface", "text-text"],
  ])("%s", (_name, props, fill, words) => {
    const button = render(<Button {...props}>Save</Button>);
    expect(has(button, fill, words, "border-border-control")).toEqual([fill, words, "border-border-control"]);
  });
});

describe("the Button's states look different", () => {
  const answers = (button: HTMLElement) =>
    [...button.classList].filter((name) => name.startsWith("data-[hovered]") || name.includes("pressed]:"));

  it("unavailable has its own fill and words, and is not merely faded", () => {
    const button = render(
      <Button rank="primary" aria-disabled reason="Pick a date first">
        Save
      </Button>,
    );
    expect(has(button, "bg-surface-2", "text-text-muted", "bg-primary")).toEqual([
      "bg-surface-2",
      "text-text-muted",
    ]);
    expect(button.className).not.toContain("opacity");
    expect(answers(button)).toEqual([]);
  });

  it.each(["primary", "quiet", "danger"] as const)(
    "%s answers the pointer and a press when ready",
    (rank) => {
      const button = render(<Button rank={rank}>Save</Button>);
      expect(answers(button).some((name) => name.startsWith("data-[hovered]"))).toBe(true);
      expect(answers(button)).toContain("data-[pressed]:translate-y-px");
      expect(button.querySelector("[data-busy-mark]")).toBeNull();
    },
  );

  it("busy keeps its rank, shows a mark and answers neither", () => {
    const button = render(
      <Button rank="primary" busy aria-disabled>
        Save
      </Button>,
    );
    expect(has(button, "bg-primary", "bg-surface-2")).toEqual(["bg-primary"]);
    expect(button.querySelector('[data-busy-mark][aria-hidden="true"]')).not.toBeNull();
    expect(answers(button)).toEqual([]);
    expect(button.textContent).toBe("Save");
  });
});

describe("the Button's classes", () => {
  it.each([
    ["a class string", "extra-class"],
    ["a class function", () => "extra-class"],
  ])("keeps the base classes with %s", (_name, className) => {
    const button = render(<Button className={className}>Save</Button>);
    expect(button.classList.contains("extra-class")).toBe(true);
    expect(button.classList.contains("rounded-md")).toBe(true);
    expect(button.classList.contains("focus-visible:outline-focus")).toBe(true);
  });
});
