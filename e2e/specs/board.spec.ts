import { expect, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { CONNECTORS, errorLeaks, localWhen, pickerRow, watchErrors } from "../support/publishing";

// The board on the real API: a post scheduled three days ahead is taken back to Draft with the keyboard alone. The screen's
// states, accessibility and layout come from the screen catalogue.
const TEXT = "A post that goes back to draft from the board";
const THREE_DAYS = 3 * 24 * 60 * 60;

test("keyboard Move to unschedules a scheduled post into Draft", async ({ page }) => {
  const { workspace } = await loadFounder();
  const errors: string[] = [];
  watchErrors(page, errors);
  const channel = await CONNECTORS.mastodon(page, workspace.id);

  await page.goto(`/w/${workspace.id}/posts/new`);
  await pickerRow(page, channel).click();
  await page.getByTestId("composer-base").fill(TEXT);
  await page.getByTestId("schedule-when").fill(localWhen(THREE_DAYS));
  await page.getByTestId("schedule-submit").click();
  await expect(page.getByTestId("schedule-done")).toBeVisible();

  await page.goto(`/w/${workspace.id}/board`);
  const cardIn = (column: string) =>
    page.getByTestId(`board-column-${column}`).getByTestId("board-card").filter({ hasText: TEXT });
  await expect(cardIn("scheduled")).toBeVisible();

  await cardIn("scheduled").getByTestId("board-move").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("board-move-impact")).toContainText("becomes a draft");
  await expect(cardIn("scheduled")).toBeVisible();
  await page.getByTestId("board-move-confirm").focus();
  await page.keyboard.press("Enter");

  await expect(cardIn("draft")).toBeVisible();
  await expect(cardIn("scheduled")).toHaveCount(0);
  expect(await errorLeaks(errors), "no error body holds a secret").toEqual([]);
});
