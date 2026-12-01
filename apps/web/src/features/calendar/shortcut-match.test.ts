import { afterEach, describe, expect, it } from "vitest";
import { isRemappable, type KeyPress, matchesShortcut, ownerOf } from "./shortcut-match";

afterEach(() => document.body.replaceChildren());

const press = (over: Partial<KeyPress> = {}): KeyPress => ({
  key: "m",
  code: "KeyM",
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  repeat: false,
  isComposing: false,
  target: document.body,
  ...over,
});
const inside = (html: string): Element => {
  const parsed = new DOMParser().parseFromString(html, "text/html").body.firstElementChild as Element;
  document.body.replaceChildren(document.adoptNode(parsed));
  return parsed;
};

describe("when a key press is the move shortcut", () => {
  it.each([
    ["the key m", {}, "m", true],
    ["a capital M", { key: "M" }, "m", true],
    ["the physical M of a keyboard that types no Latin letter", { key: "ة", code: "KeyM" }, "m", true],
    ["a punctuation key that sits where M is on QWERTY", { key: ",", code: "KeyM" }, "m", false],
    ["a punctuation key whose place is not M", { key: ",", code: "KeyW" }, "m", false],
    ["another layout's key that sits where M is on QWERTY", { key: "x", code: "KeyM" }, "m", false],
    ["a remapped key", { key: "j", code: "KeyJ" }, "j", true],
    ["the old key after a remap", {}, "j", false],
    ["a remapped punctuation key", { key: ".", code: "Period" }, ".", true],
    ["Ctrl+M", { ctrlKey: true }, "m", false],
    ["Alt+M", { altKey: true }, "m", false],
    ["Meta+M", { metaKey: true }, "m", false],
    ["a held key", { repeat: true }, "m", false],
    ["a key during composition", { isComposing: true }, "m", false],
  ] as const)("is %s: %s", (_name, over, wanted, expected) => {
    expect(matchesShortcut(press(over), wanted, true)).toBe(expected);
  });

  it("is never a match while shortcuts are off", () => {
    expect(matchesShortcut(press(), "m", false)).toBe(false);
  });

  it.each([
    ["a text input", "<input />"],
    ["a text area", "<textarea></textarea>"],
    ["a select", "<select></select>"],
    ["an editable region", '<div contenteditable="true"></div>'],
    ["a combobox", '<div role="combobox"></div>'],
    ["a text box role", '<div role="textbox"></div>'],
    ["a child of an editable region", '<div contenteditable="true"><span>x</span></div>'],
  ])("does not fire in %s", (_name, html) => {
    const field = inside(html);
    const target = field.querySelector("span") ?? field;
    expect(matchesShortcut(press({ target }), "m", true)).toBe(false);
  });

  it("fires on a button", () => {
    expect(matchesShortcut(press({ target: inside("<button>go</button>") }), "m", true)).toBe(true);
  });
});

describe("the keys a person may choose for the move shortcut", () => {
  it.each([
    ["a letter", "j", true],
    ["a digit", "7", true],
    ["a punctuation key", ".", true],
    ["Space", " ", false],
    ["Enter", "Enter", false],
    ["Escape", "Escape", false],
    ["Tab", "Tab", false],
    ["an arrow", "ArrowLeft", false],
    ["two characters", "jk", false],
    ["nothing", "", false],
  ])("%s is remappable: %s", (_name, key, expected) => {
    expect(isRemappable(key)).toBe(expected);
  });

  it.each([
    [" ", "press"],
    ["Enter", "confirm"],
    ["Escape", "cancel"],
    ["Tab", "focus"],
    ["ArrowUp", "arrows"],
    ["j", null],
  ])("names the owner of %j as %s", (key, owner) => {
    expect(ownerOf(key)).toBe(owner);
  });
});
