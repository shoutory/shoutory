import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { axeViolations } from "../support/quality";
import { setPreferences } from "../support/screens";

// The founder reads what the workspace's AI spent today against its daily limit, and changes the limit. The spec puts
// the limit back, so no later screen changes. No provider is called: nothing was spent.

// The amounts are wrapped in direction marks, which the pattern steps over.
const spent = (cap: string) => new RegExp(`About \\W*\\$0\\.00\\W* of \\W*\\$${cap}\\.00\\W* used today`);

async function saveLimit(page: Page, dollars: string): Promise<void> {
  await page.getByTestId("ai-limit").fill(dollars);
  await page.getByTestId("ai-limit-save").press("Enter");
  await expect(page.getByTestId("ai-usage-figures")).toContainText(spent(dollars));
}

const words = (page: Page) => page.getByTestId("ai-words-item");

async function saveWords(page: Page): Promise<void> {
  const saved = page.waitForResponse(
    (answer) => answer.url().endsWith("/brand-kit") && answer.request().method() === "PUT",
  );
  await page.getByTestId("ai-words-save").press("Enter");
  expect((await saved).status()).toBe(200);
}

// The list is left empty, as it was found, so no later screen changes.
test("the words to avoid are added, kept and removed, in both languages", async ({ page }) => {
  const founder = await loadFounder();
  const settings = `/w/${founder.workspace.id}/settings/agents`;
  await setPreferences(page, "en", "light");
  await page.goto(settings);
  await expect(page.getByTestId("ai-words-empty")).toBeVisible();

  await page.getByTestId("ai-word").fill("guaranteed");
  await page.getByTestId("ai-word").press("Enter");
  await page.getByTestId("ai-word").fill("عرض");
  await page.getByTestId("ai-word").press("Enter");
  await saveWords(page);
  await page.reload();
  await expect(words(page)).toHaveCount(2);
  expect(await axeViolations(page)).toEqual([]);

  await setPreferences(page, "ar", "light");
  await page.goto(settings);
  await expect(words(page)).toHaveCount(2);
  expect(await axeViolations(page)).toEqual([]);
  for (let left = 2; left > 0; left -= 1) {
    await words(page).first().getByRole("button").press("Enter");
    await expect(words(page)).toHaveCount(left - 1);
  }
  await saveWords(page);
  await setPreferences(page, "en", "light");
  await page.reload();
  await expect(page.getByTestId("ai-words-empty")).toBeVisible();
});

test("T-06 usage shows spent against the cap", async ({ page }) => {
  const founder = await loadFounder();
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${founder.workspace.id}/settings/agents`);
  const figures = page.getByTestId("ai-usage-figures");
  await expect(figures).toContainText(spent("5"));
  expect(await axeViolations(page)).toEqual([]);

  await saveLimit(page, "7");
  await page.reload();
  await expect(figures).toContainText(spent("7"));
  await saveLimit(page, "5");
});
