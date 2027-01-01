import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, mount } from "../../test/support/app";
import { OfflineBanner } from "./offline-banner";

afterEach(closeApp);

function render(onLine: boolean) {
  vi.stubGlobal("navigator", { onLine, languages: ["en"] });
  return mount(<OfflineBanner />);
}
const fire = (name: "online" | "offline") => act(() => void window.dispatchEvent(new Event(name)));

describe("OfflineBanner", () => {
  it.each([
    ["online", true, false],
    ["offline", false, true],
  ])("starts %s: banner shown is %s", (_name, onLine, shown) => {
    const host = render(onLine);
    expect(host.textContent?.includes("You are offline")).toBe(shown);
  });

  it("takes no room while empty, so that a page's title has no space above it", () => {
    const host = render(true);
    expect(host.querySelector('[role="status"]')?.className).toContain("empty:sr-only");
  });

  it("shows on an offline event and hides on the next online event", () => {
    const host = render(true);
    fire("offline");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("You are offline");
    fire("online");
    expect(host.textContent).not.toContain("You are offline");
  });
});
