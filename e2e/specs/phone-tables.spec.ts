import { expect, test } from "@playwright/test";
import { inPage, openScreen } from "../support/quality";
import { LOCALES, SCREENS } from "../support/screens";

// On a phone the screens that list things in a table show one card for each row, so nothing scrolls sideways.
const PHONE = { width: 390, height: 844 };
const LISTS = [
  "security",
  "notification-settings",
  "members",
  "roles",
  "org-members",
  "clients",
  "share-links",
  "api-keys",
  "agents",
  "request-log",
  "audit",
  "rss",
  "evergreen",
  "approvals",
  "channel-detail",
  "import",
  "import-review",
  "all-clients",
  "all-clients-channels",
  "admin-users",
  "admin-workspaces",
  "flags",
  "providers",
  "connected-apps",
];
const screens = SCREENS.filter((screen) => LISTS.includes(screen.id));

test("every list screen named here is in the catalogue", () => {
  const found = new Set(screens.map((screen) => screen.id));
  expect(LISTS.filter((id) => !found.has(id))).toEqual([]);
});

for (const locale of LOCALES) {
  for (const screen of screens) {
    test(`phone: the ${screen.id} screen lists in cards and does not scroll sideways (${locale})`, async ({
      browser,
    }) => {
      const options = { audience: screen.audience, locale, theme: "light" as const, viewport: PHONE };
      await inPage(browser, options, async (page) => {
        await openScreen(page, screen, browser);
        await expect(page.locator("main table")).toHaveCount(0);
        for (const region of screen.scrollRegions ?? []) {
          // A screen with one list for each app or client has the region more than once.
          await expect(page.getByTestId(region).first()).toBeAttached();
          const lists = await page.getByTestId(region).all();
          for (const list of lists) {
            const beyond = await list.evaluate((element) => element.scrollWidth - element.clientWidth);
            expect(beyond, `${region} scrolls sideways`).toBeLessThanOrEqual(0);
          }
        }
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, "the page scrolls sideways").toBeLessThanOrEqual(0);
      });
    });
  }
}
