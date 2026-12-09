import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, openApp, settle, stubApi } from "../../test/support/app";
import { stubPortal } from "../../test/support/portal";

// Every frame a person can land in tells them the browser is offline: the sign-in frame, the client portal and the three
// pages opened from a shared link, not only the signed-in shell.
afterEach(() => {
  vi.unstubAllGlobals();
  closeApp();
});

const goOffline = () => {
  vi.stubGlobal("navigator", { ...navigator, onLine: false });
  act(() => void window.dispatchEvent(new Event("offline")));
};
const banner = (host: HTMLElement) => host.querySelector('[role="status"]')?.textContent ?? "";

describe("the offline banner outside the signed-in shell", () => {
  it.each([
    ["the sign-in frame", "/sign-in"],
    ["the share preview", "/share/preview"],
    ["the share calendar", "/share/calendar"],
    ["the share connect page", "/share/connect"],
  ])("shows on %s while the browser is offline", async (_name, path) => {
    stubApi();
    const { host } = await openApp(path);
    await settle();
    goOffline();
    expect(banner(host)).toMatch(/offline/i);
  });

  it("shows in the client portal while the browser is offline", async () => {
    stubPortal();
    const { host } = await openApp("/portal");
    await settle();
    goOffline();
    expect(banner(host)).toMatch(/offline/i);
  });
});
