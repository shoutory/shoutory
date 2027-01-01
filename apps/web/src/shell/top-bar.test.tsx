import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, openApp, settle, stubApi } from "../../test/support/app";

afterEach(() => {
  closeApp();
  vi.restoreAllMocks();
});

function onPhone() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === "(width < 48rem)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }) as never,
  );
}

const HELP = 'a[href="https://docs.shoutory.com"]';

// What a screen reader is given of a control: its words without its pictures.
const said = (control: Element) => {
  const words = control.cloneNode(true) as Element;
  for (const picture of words.querySelectorAll("[aria-hidden]")) picture.remove();
  return words.textContent;
};

const control = (host: ParentNode, id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement;

const focusOn = async (element: HTMLElement) => {
  // A tooltip opens for the keyboard only after a key says that the keyboard is in use.
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    element.focus();
  });
  await settle();
};

describe("the top bar at a desk", () => {
  it("names the workspace in one button, with its picture and an arrow, that opens the searchable list", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    const header = host.querySelector("header") as HTMLElement;
    expect(header.querySelector('[role="combobox"], label')).toBeNull();
    const button = control(header, "switcher-workspace");
    expect(button.tagName).toBe("BUTTON");
    expect(button.querySelector('[data-testid="avatar"]')).not.toBeNull();
    expect(button.querySelector('svg[data-icon="switch"]')).not.toBeNull();
    click(button);
    await settle();
    expect(document.querySelector('[data-testid="palette-search"]')).not.toBeNull();
  });

  it.each([
    ["bell", "Notifications"],
    ["account-menu", "Account"],
  ])("shows %s as a picture that has a name, and says it in a tooltip", async (id, name) => {
    stubApi();
    const { host } = await openApp("/w/w1");
    const button = control(host, id);
    expect(button.textContent?.includes(name) || button.getAttribute("aria-label") === name).toBe(true);
    await focusOn(button);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(name);
  });

  it("draws the bell and the person's picture in place of the words", async () => {
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(control(host, "bell").querySelector('svg[data-icon="notifications"]')).not.toBeNull();
    const account = control(host, "account-menu");
    expect(account.querySelector('[data-testid="avatar"]')).not.toBeNull();
    expect(account.querySelector(".sr-only")?.textContent).toBe("Account");
    // No room is kept inside the bell for a figure it does not have.
    expect(control(host, "bell-count").className).toContain("absolute");
    expect(control(host, "bell-count").textContent).toBe("");
  });
});

describe("Help", () => {
  it.each([
    ["a phone", true, 0],
    ["a desk", false, 1],
  ])("on %s stands in one place", async (_name, phone, inBar) => {
    if (phone) onPhone();
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(host.querySelectorAll(`header ${HELP}`)).toHaveLength(inBar);
    click(host.querySelector('[data-testid="account-menu"]') as HTMLElement);
    await settle();
    expect(document.querySelectorAll(`[role="dialog"] ${HELP}`)).toHaveLength(1 - inBar);
  });
});

// The height of the bar is measured in a real browser; here, what it holds on a phone.
describe("the switcher on a phone", () => {
  it("is one button that names the workspace and opens the workspaces in a sheet", async () => {
    onPhone();
    stubApi();
    const { host, router } = await openApp("/w/w1");
    const header = host.querySelector("header") as HTMLElement;
    expect(header.querySelector('[role="combobox"]')).toBeNull();
    const button = header.querySelector('[data-testid="switcher-workspace"]') as HTMLElement;
    expect(said(button)).toBe("Workspace Acme One");
    click(button);
    await settle();
    const options = [...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"]')];
    expect(options.slice(0, 3).map((option) => option.textContent)).toEqual([
      "Acme One",
      "Acme Two",
      "Beta Main",
    ]);
    click(options[1] as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe("/w/w2");
  });
});
