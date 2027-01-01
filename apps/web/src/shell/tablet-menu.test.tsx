import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, openApp, settle, stubApi } from "../../test/support/app";

afterEach(() => {
  closeApp();
  vi.restoreAllMocks();
});

function onTablet() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === "(48rem <= width < 64rem)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }) as never,
  );
}

const mainNav = () => document.querySelector('nav[aria-label="Main navigation"]');

describe("between a phone and a desk", () => {
  it("has no rail, and a Menu button at the start of the top bar", async () => {
    onTablet();
    stubApi();
    const { host } = await openApp("/w/w1");
    expect(mainNav()).toBeNull();
    const first = host.querySelector("header button");
    expect(first?.textContent).toBe("Menu");
  });

  it("opens the whole menu over the page, and closes it on the way to a page", async () => {
    onTablet();
    stubApi();
    const { host, router } = await openApp("/w/w1");
    click(host.querySelector('[data-testid="menu-open"]') as HTMLElement);
    await settle();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const names = [...dialog.querySelectorAll("a")].map((link) => link.textContent);
    expect(names).toEqual(expect.arrayContaining(["New post", "Home", "Campaigns", "Settings"]));
    click(dialog.querySelector('[data-testid="nav-campaigns"]') as HTMLElement);
    await settle();
    expect(router.state.location.pathname).toBe("/w/w1/campaigns");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
