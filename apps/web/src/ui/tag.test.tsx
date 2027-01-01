import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LabelChip } from "../features/labels/label-chip";
import { LabelTag, StatusTag, TagRow } from "./tag";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
beforeAll(() => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

const draw = (element: React.ReactElement) => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root?.render(<I18nProvider i18n={i18n}>{element}</I18nProvider>));
  return host;
};
const classes = (element: Element | null | undefined, ...names: string[]) =>
  names.filter((name) => element?.classList.contains(name));

describe("a status tag", () => {
  it.each([
    ["success", "done"],
    ["info", "scheduled"],
    ["attention", "waiting"],
    ["danger", "failed"],
    ["neutral", "draft"],
  ] as const)("in %s has its tint, its own mark in its colour and words in the text's", (tone, mark) => {
    const tag = draw(
      <StatusTag tone={tone} mark={mark}>
        Words
      </StatusTag>,
    ).firstElementChild;
    const shape = ["min-h-6", "rounded-pill", "px-2", "text-tag", "font-medium", "text-text"];
    expect(classes(tag, ...shape, `bg-${tone}-bg`)).toEqual([...shape, `bg-${tone}-bg`]);
    const drawn = tag?.querySelector(`svg[data-icon="${mark}"]`);
    expect([drawn?.getAttribute("width"), drawn?.getAttribute("aria-hidden")]).toEqual(["16", "true"]);
    expect(classes(drawn?.parentElement, `text-${tone}`)).toEqual([`text-${tone}`]);
    expect(classes(drawn?.parentElement, "animate-spin")).toEqual([]);
    expect(tag?.textContent).toBe("Words");
  });

  it("turns the mark of what is still going", () => {
    const tag = draw(
      <StatusTag tone="info" mark="working">
        Publishing
      </StatusTag>,
    );
    expect(tag.querySelector('svg[data-icon="working"]')?.parentElement?.classList).toContain("animate-spin");
  });
});

const LONG = "A campaign with a very long name indeed";

describe("a label tag", () => {
  it("is on the surface with a border, and a dot of its colour before its name", () => {
    const tag = draw(<LabelChip name="Launch" colour="teal" />).firstElementChild;
    expect(classes(tag, "bg-surface", "border", "rounded-pill")).toEqual([
      "bg-surface",
      "border",
      "rounded-pill",
    ]);
    const dot = tag?.querySelector('[data-colour="teal"]');
    expect(classes(dot, "size-2", "bg-label-teal")).toEqual(["size-2", "bg-label-teal"]);
    expect(tag?.querySelector("[tabindex]")).toBeNull();
  });

  it("cuts a long name at 12rem, and tells it whole under the pointer, the keyboard and a reader", () => {
    const name = draw(<LabelTag name={LONG} />).querySelector("[title]") as HTMLElement;
    expect(name.textContent).toBe(LONG);
    expect(name.getAttribute("title")).toBe(LONG);
    expect(name.tabIndex).toBe(0);
    expect(classes(name, "max-w-48", "truncate", "focus:max-w-none", "focus:whitespace-normal")).toEqual([
      "max-w-48",
      "truncate",
      "focus:max-w-none",
      "focus:whitespace-normal",
    ]);
  });

  it("is a button where it does something, with a finger's height on touch", () => {
    const pressed = vi.fn();
    const button = draw(<LabelTag name="spring" onPress={pressed} aria-label="Show spring" />).querySelector(
      "button",
    ) as HTMLElement;
    expect(button.getAttribute("aria-label")).toBe("Show spring");
    expect(classes(button, "pointer-coarse:min-h-11")).toEqual(["pointer-coarse:min-h-11"]);
    act(() => button.click());
    expect(pressed).toHaveBeenCalledOnce();
  });
});

describe("a row of tags", () => {
  const tags = (count: number) =>
    Array.from({ length: count }, (_, at) => ({ key: `t${at}`, tag: <LabelTag name={`Tag ${at}`} /> }));
  const words = (host: ParentNode) => [...host.querySelectorAll("li")].map((item) => item.textContent);

  it.each([1, 3])("of %s shows them all", (count) => {
    const host = draw(<TagRow tags={tags(count)} />);
    expect(words(host)).toHaveLength(count);
    expect(host.querySelector("button")).toBeNull();
  });

  it("of five shows three and a button for the other two, and then all of them, the focus on the fourth", () => {
    const host = draw(<TagRow tags={tags(5)} />);
    const more = host.querySelector("button") as HTMLElement;
    expect([more.textContent, more.getAttribute("aria-label")]).toEqual(["+2", "Show 2 more"]);
    expect(words(host)).toEqual(["Tag 0", "Tag 1", "Tag 2", "+2"]);
    act(() => more.click());
    expect(words(host)).toEqual(["Tag 0", "Tag 1", "Tag 2", "Tag 3", "Tag 4"]);
    expect(document.activeElement?.textContent).toBe("Tag 3");
  });
});
