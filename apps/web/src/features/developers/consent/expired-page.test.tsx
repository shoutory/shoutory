import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeApp, openApp, stubApi } from "../../../../test/support/app";

afterEach(() => closeApp());

// An app whose registration was purged lands here: it is told what to do, and nothing from the request is shown.
describe("the expired-registration page", () => {
  it.each([
    ["en", "This app's link to Shoutory has expired", "remove Shoutory and add it again"],
    ["ar", "انتهت صلاحية ارتباط هذا التطبيق بـ\u00a0Shoutory", "أزل Shoutory ثم أضفه من جديد"],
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

  it("links to a help section that exists", async () => {
    stubApi({});
    const { host } = await openApp("/oauth/expired");
    const page = "https://github.com/shoutory/shoutory/blob/main/docs/developers/mcp.md#";
    const href = host.querySelector<HTMLAnchorElement>(`a[href^="${page}"]`)?.getAttribute("href") ?? "";
    const docs = readFileSync(resolve(__dirname, "../../../../../../docs/developers/mcp.md"), "utf8");
    const anchors = [...docs.matchAll(/^#{2,4} (.+)$/gm)].map(([, heading]) =>
      (heading as string)
        .toLowerCase()
        .replace(/[^\p{L}\p{N} -]/gu, "")
        .replaceAll(" ", "-"),
    );
    expect(anchors).toContain(href.slice(page.length));
  });
});

// Where a sign-in ends when there is no address it can be sent back to.
describe("the page for an app that could not sign in", () => {
  it.each([
    ["en", "Nothing was shared"],
    ["ar", "لم يُشارَك أي شيء"],
  ] as const)(
    "tells a person in %s, without a session, and shows nothing from the address",
    async (locale, words) => {
      stubApi({});
      const { host } = await openApp("/oauth/error?error_description=evil-canary-2", locale);
      expect(host.querySelector("h1")?.textContent).toBeTruthy();
      expect(host.textContent).toContain(words);
      expect(host.textContent).not.toContain("evil-canary-2");
    },
  );
});
