import { afterEach, describe, expect, it } from "vitest";
import { click, closeApp, openApp, pick, press, stubApi, type } from "../../test/support/app";
import { readMoveKey, readShortcuts, readWeekStart } from "./prefs";

afterEach(closeApp);

const moveKey = (host: ParentNode) => host.querySelector<HTMLInputElement>('[data-testid="move-key"]');

describe("the calendar choices on the profile page", () => {
  it("keeps a first day of the week of its own, and the workspace's again when asked", async () => {
    stubApi();
    const { host } = await openApp("/account/profile");
    expect(readWeekStart()).toBeNull();
    pick(host, "First day of the week", "Monday");
    expect(readWeekStart()).toBe(1);
    pick(host, "First day of the week", "Follow the workspace");
    expect(readWeekStart()).toBeNull();
  });

  it("turns single-key shortcuts off, which hides the key that starts a move", async () => {
    stubApi();
    const { host } = await openApp("/account/profile");
    expect(readShortcuts()).toBe(true);
    expect(moveKey(host)).not.toBeNull();
    click(host.querySelector<HTMLInputElement>('input[type="checkbox"][role="switch"]') as HTMLElement);
    expect(readShortcuts()).toBe(false);
    expect(moveKey(host)).toBeNull();
  });

  it("shows an example key in the empty move key field", async () => {
    stubApi();
    const { host } = await openApp("/account/profile");
    expect(moveKey(host)?.placeholder).toBe("M");
  });

  it("keeps the key typed as the move key", async () => {
    stubApi();
    const { host } = await openApp("/account/profile");
    expect(readMoveKey()).toBe("m");
    type(moveKey(host) as HTMLInputElement, "j");
    expect(readMoveKey()).toBe("j");
  });

  it.each([
    ["Escape", "cancelling a move"],
    ["Enter", "confirming a move"],
    [" ", "pressing the focused button"],
    ["ArrowLeft", "moving a post to another day"],
  ])("refuses %j as the move key and names what the key does", async (key, job) => {
    stubApi();
    const { host } = await openApp("/account/profile");
    press(moveKey(host) as HTMLInputElement, key);
    expect(host.textContent).toContain(`That key is used for ${job}. Choose another.`);
    expect(readMoveKey()).toBe("m");
  });
});
