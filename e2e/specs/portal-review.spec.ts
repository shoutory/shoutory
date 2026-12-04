import { expect, test } from "@playwright/test";
import { expectNoPolicyViolation, setPreferences } from "../support/screens";

const LINK_PART = "e2e-quality-link-0123456789-ABCDEFGHIJKLMNO";

test.use({ storageState: { cookies: [], origins: [] } });

test("the review page is reachable by keyboard and its open button is the only action", async ({ page }) => {
  await page.goto(`/review#token=${LINK_PART}`);
  await page.locator("h1").first().waitFor();
  await expect(page.getByTestId("review-open")).toBeVisible();
  expect(await page.getByRole("button").count()).toBe(1);
  expect(page.url()).not.toContain(LINK_PART);
  for (let presses = 0; presses < 6; presses += 1) {
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    if (focused === "review-open") return;
  }
  throw new Error("the open button is not reachable by Tab");
});

test("the review page reads right to left in Arabic", async ({ page }) => {
  await setPreferences(page, "ar", "light");
  await page.goto(`/review#token=${LINK_PART}`);
  await page.locator("h1").first().waitFor();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expectNoPolicyViolation(page);
});
