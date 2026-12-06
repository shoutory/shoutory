import { afterEach, describe, expect, it } from "vitest";
import { byText, click, closeApp, openApp, press, stubApi, type } from "../../test/support/app";

afterEach(closeApp);

const dialog = () => document.querySelector('[role="dialog"]');
const search = () => document.querySelector<HTMLInputElement>('[role="dialog"] input') as HTMLInputElement;
const options = () => [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent);

// A list that scrolls needs a keyboard stop, and the options take virtual focus from the search field, so the list does
// not scroll on its own: a long one scrolls the dialog, which holds the search field.
describe("the command palette list", () => {
  it("has no scroll of its own", async () => {
    stubApi();
    await openApp("/w/w1");
    press(document.body, "k", { ctrlKey: true });
    const list = document.querySelector<HTMLElement>('[role="dialog"] [role="listbox"]');
    expect(list).not.toBeNull();
    expect(list?.className).not.toMatch(/overflow|max-h/);
  });
});

describe("the command palette", () => {
  it.each([
    ["Ctrl+K", { ctrlKey: true }],
    ["Cmd+K", { metaKey: true }],
  ])("%s opens it with the title as its name", async (_name, modifiers) => {
    stubApi();
    await openApp("/w/w1");
    press(document.body, "k", modifiers);
    const name = document.getElementById(dialog()?.getAttribute("aria-labelledby") ?? "")?.textContent;
    expect(name).toBe("Switch workspace");
  });

  it("opens from its visible button, which shows the shortcut", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    click(byText(host, "button", "Ctrl/Cmd+K"));
    expect(dialog()).not.toBeNull();
  });

  it("typing filters the workspaces, Enter switches to the chosen one and closes it", async () => {
    stubApi();
    const { router } = await openApp("/w/w1");
    press(document.body, "k", { ctrlKey: true });
    const input = search();
    type(input, "two");
    expect(options()).toEqual(["Acme Two"]);
    press(input, "Enter");
    expect(router.state.location.pathname).toBe("/w/w2");
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(document.querySelector("h1"));
    press(document.body, "k", { ctrlKey: true });
    expect(search().value).toBe("");
  });

  it("names its search field", async () => {
    stubApi();
    await openApp("/w/w1");
    press(document.body, "k", { ctrlKey: true });
    const input = search();
    const labelled = (input.getAttribute("aria-labelledby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent);
    expect([input.getAttribute("aria-label"), ...labelled]).toContain("Search workspaces");
  });

  it("says Nothing found when no workspace matches", async () => {
    stubApi();
    await openApp("/w/w1");
    press(document.body, "k", { ctrlKey: true });
    type(search(), "zzzz");
    expect(dialog()?.textContent).toContain("Nothing found");
    expect(options().filter((text) => text !== "Nothing found")).toEqual([]);
  });
});
