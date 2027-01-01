import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { CONNECTORS, pickerRow } from "../support/publishing";
import { axeViolations, inPage } from "../support/quality";

// Journey: two posts wait in a queue. Their order is changed with the keyboard alone on a phone-sized screen, in both
// languages, and then both are deleted from the posts list at once and brought back.
const STAMP = Date.now();
const QUEUE = `Team queue ${STAMP}`;
const FIRST = `Team post one ${STAMP}`;
const SECOND = `Team post two ${STAMP}`;
const PHONE = { width: 390, height: 844 };

// A slot every day, so two posts always find two free ones.
async function makeQueue(page: Page, workspace: string, channel: string): Promise<void> {
  await page.goto(`/w/${workspace}/queues`);
  await page.getByTestId("queue-new").click();
  await page.getByTestId("queue-name").fill(QUEUE);
  await page.locator(`[data-testid='queue-channel'][data-channel='${channel}']`).click();
  for (let day = 0; day < 7; day += 1) {
    await page.getByTestId("queue-add-slot").click();
    if (day > 0) {
      await page.getByTestId("queue-slot-row").nth(day).getByRole("button").first().click();
      await page.getByRole("option").nth(day).click();
    }
  }
  await page.getByTestId("queue-save").click();
  await expect(page.getByTestId("queue-editor")).toBeHidden();
}

async function addToQueue(page: Page, workspace: string, channel: string, text: string): Promise<void> {
  await page.goto(`/w/${workspace}/posts/new`);
  await pickerRow(page, channel).click();
  await page.getByTestId("composer-base").fill(text);
  await page.getByTestId("queue-add").click();
  await page.getByTestId("queue-choose").click();
  await page.getByRole("option", { name: QUEUE }).click();
  await page.getByTestId("queue-add-confirm").click();
  await expect(page.getByTestId("queue-added")).toHaveAttribute("data-slot", "slot");
}

async function arrangedQueue(page: Page, workspace: string) {
  await page.goto(`/w/${workspace}/queues`);
  const card = page.getByTestId("queue-card").filter({ hasText: QUEUE });
  await card.getByTestId("action-menu").click();
  await page.getByTestId("queue-arrange").click();
  return card.getByTestId("queue-post");
}

// The first post goes down one place, with no pointer.
async function moveFirstDown(page: Page, workspace: string, after: readonly string[]): Promise<void> {
  const rows = await arrangedQueue(page, workspace);
  await expect(rows).toHaveCount(2);
  await rows.first().getByTestId("queue-post-move").press("Enter");
  await page.getByTestId("queue-move-down").press("Enter");
  await expect(page.getByTestId("queue-moved")).not.toBeEmpty();
  await expect(rows).toContainText([...after]);
  expect(await axeViolations(page), "an arranged queue").toEqual([]);
}

async function deleteAndUndo(page: Page, workspace: string): Promise<void> {
  await page.goto(`/w/${workspace}/posts`);
  const rows = page.getByTestId("post-row").filter({ hasText: String(STAMP) });
  await expect(rows).toHaveCount(2);
  await rows.nth(0).getByTestId("post-choose").click();
  await rows.nth(1).getByTestId("post-choose").click();
  expect(await axeViolations(page), "the bulk bar").toEqual([]);
  await page.getByTestId("bulk-delete").click();
  await page.getByTestId("bulk-delete-confirm").click();
  await expect(rows).toHaveCount(0);
  await page.getByTestId("bulk-undo").click();
  await expect(rows).toHaveCount(2);
  await expect(await arrangedQueue(page, workspace)).toHaveCount(2);
}

// Both posts go two weeks later by naming the new day of the first of them.
async function moveToNewDay(page: Page, workspace: string): Promise<void> {
  await page.goto(`/w/${workspace}/posts`);
  const rows = page.getByTestId("post-row").filter({ hasText: String(STAMP) });
  await rows.nth(0).getByTestId("post-choose").click();
  await rows.nth(1).getByTestId("post-choose").click();
  const day = page.getByTestId("bulk-day");
  const later = new Date(`${await day.inputValue()}T12:00:00Z`);
  later.setUTCDate(later.getUTCDate() + 14);
  await day.fill(later.toISOString().slice(0, 10));
  await expect(page.getByTestId("bulk-move-days")).toContainText("14 days later");
  await page.getByTestId("bulk-move").click();
  await expect(page.getByTestId("bulk-results").getByRole("listitem")).toContainText(["Done", "Done"]);
}

test("reorder by keyboard (ar, en, 390 px); bulk delete and undo", async ({ browser, page }) => {
  const { workspace } = await loadFounder();
  const channel = await CONNECTORS.mastodon(page, workspace.id);
  await makeQueue(page, workspace.id, channel);
  await addToQueue(page, workspace.id, channel, FIRST);
  await addToQueue(page, workspace.id, channel, SECOND);
  const phone = { audience: "founder", theme: "light", viewport: PHONE } as const;
  await inPage(browser, { ...phone, locale: "en" }, (small) =>
    moveFirstDown(small, workspace.id, [SECOND, FIRST]),
  );
  await inPage(browser, { ...phone, locale: "ar" }, (small) =>
    moveFirstDown(small, workspace.id, [FIRST, SECOND]),
  );
  await inPage(browser, { ...phone, locale: "en" }, async (small) => {
    await deleteAndUndo(small, workspace.id);
    await moveToNewDay(small, workspace.id);
  });
});
