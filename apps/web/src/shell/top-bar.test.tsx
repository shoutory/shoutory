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
    expect(button.textContent).toBe("Workspace Acme One");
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
