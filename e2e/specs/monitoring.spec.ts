import { expect, type Page, test } from "@playwright/test";
import { axeViolations, inPage, openScreen } from "../support/quality";
import { LOCALES, SCREENS, type Screen } from "../support/screens";

const WIDTHS = [1440, 768, 390] as const;
const PARTS = ["causes", "servers", "requests", "publishing", "queue", "work", "databases", "grow"];

const screen = SCREENS.find((entry) => entry.id === "monitoring") as Screen;
const numbers = SCREENS.find((entry) => entry.id === "numbers") as Screen;
const NUMBERS_PARTS = ["posts", "organizations", "now", "first-post", "networks", "origins", "days"];

const sidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    test(`the monitoring page shows every part without scrolling sideways (${locale}, ${width} px)`, async ({
      browser,
    }) => {
      const viewport = { width, height: 900 };
      await inPage(browser, { audience: "founder", locale, theme: "light", viewport }, async (page) => {
        await openScreen(page, screen, browser);
        await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
        for (const part of PARTS) await expect(page.getByTestId(`monitoring-${part}`)).toBeVisible();
        expect(await sidewaysScroll(page)).toBeLessThanOrEqual(0);
        expect(await axeViolations(page)).toEqual([]);
      });
    });
  }
}

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    test(`the platform numbers show every part without scrolling sideways (${locale}, ${width} px)`, async ({
      browser,
    }) => {
      const viewport = { width, height: 900 };
      await inPage(browser, { audience: "founder", locale, theme: "light", viewport }, async (page) => {
        await openScreen(page, numbers, browser);
        await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
        for (const part of NUMBERS_PARTS) await expect(page.getByTestId(`numbers-${part}`)).toBeVisible();
        expect(await sidewaysScroll(page)).toBeLessThanOrEqual(0);
        expect(await axeViolations(page)).toEqual([]);
      });
    });
  }
}

test("the platform numbers read the real server's answer, for each time shown", async ({ page }) => {
  for (const span of ["7", "30", "all"]) {
    await page.goto(`/admin/numbers?window=${span}`);
    await expect(page.getByTestId("numbers-now").locator("dl")).toBeVisible();
  }
});

test("the earlier address of the queue screen lands on the monitoring page", async ({ page }) => {
  await page.goto("/admin/queue");
  await expect(page).toHaveURL(/\/admin\/monitoring$/);
  await expect(page.getByTestId("monitoring-causes")).toBeVisible();
});

// The other tests read a fixed answer; this one holds the page's reading of an answer against the server that gives it.
test("an instance admin's page reads the real server's answer", async ({ page }) => {
  await page.goto("/admin/monitoring");
  await expect(page.getByTestId("servers-scroll").locator("tbody tr").first()).toBeVisible();
  await expect(page.getByTestId("monitoring-databases").locator("dl").first()).toBeVisible();
});
