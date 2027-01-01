import { afterEach, describe, expect, it } from "vitest";
import { closeApp, openApp, pageOf, stubApi, WORKSPACES } from "../../test/support/app";

afterEach(closeApp);

const CHANNEL = "0190a000-0000-7000-8000-0000000000c1";
const WORKSPACE = "0190a000-0000-7000-8000-0000000000a1";

// The provider sends the person back to an address with no workspace in its path.
describe("the page that says a channel is connected", () => {
  it("keeps its workspace in the menu and the switcher", async () => {
    stubApi({ workspaces: pageOf([{ ...WORKSPACES[0], id: WORKSPACE }, WORKSPACES[1]]) });
    const { host } = await openApp(`/connect/result?channel=${CHANNEL}&workspace=${WORKSPACE}`);
    const nav = host.querySelector('nav[aria-label="Main navigation"]') as HTMLElement;
    const home = [...nav.querySelectorAll("a")].find((link) => link.textContent === "Home");
    expect(home?.getAttribute("href")).toBe(`/w/${WORKSPACE}`);
    expect(host.querySelector<HTMLInputElement>('[data-testid="switcher-workspace"]')?.value).toBe(
      "Acme One",
    );
  });
});
