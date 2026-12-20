import { afterEach, describe, expect, it } from "vitest";
import { closeApp, openApp, stubApi } from "../../../../test/support/app";

afterEach(() => closeApp());

// An app whose registration was purged lands here: it is told what to do, and nothing from the request is shown.
describe("the expired-registration page", () => {
  it.each([
    ["en", "This app's link to Shoutory has expired", "remove Shoutory and add it again"],
    ["ar", "انتهت صلاحية ارتباط هذا التطبيق بـ Shoutory", "أزل Shoutory ثم أضفه من جديد"],
  ] as const)(
    "tells a person in %s to add the app again, without a session",
    async (locale, title, words) => {
      stubApi({});
      const { host } = await openApp("/oauth/expired?client_id=evil-canary-1", locale);
      expect(host.querySelector("h1")?.textContent).toBe(title);
      expect(host.textContent).toContain(words);
      expect(host.textContent).not.toContain("evil-canary-1");
    },
  );

  it("links to the connected apps of the account", async () => {
    stubApi({});
    const { host } = await openApp("/oauth/expired");
    expect(host.querySelector<HTMLAnchorElement>('a[href="/account/connected-apps"]')).not.toBeNull();
  });
});
