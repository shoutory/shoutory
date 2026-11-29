import { expect, test } from "@playwright/test";
import { seen } from "../support/control";
import { loadFounder } from "../support/journey";
import {
  CONNECTORS,
  errorLeaks,
  localWhen,
  pickerRow,
  TICK_WAIT_MS,
  targetWords,
  watchErrors,
} from "../support/publishing";

// The app's clock is the real one, so a post set a couple of minutes ahead is sent by the 30 s tick after its time. The
// spec connects its own channel, so it never depends on another test having connected one.
const SCHEDULED_WAIT_MS = TICK_WAIT_MS + 120_000;
const TEXT = "A post that waits for its time";

// Only the posts of this test's own text: another test's send to the same simulator may land while this one waits.
const sentWithText = async () => (await seen()).mastodon.stored.filter((post) => post.text === TEXT).length;

test("schedule one post: it waits for its time, then the tick sends it once", async ({ page }) => {
  const { workspace } = await loadFounder();
  const errors: string[] = [];
  watchErrors(page, errors);
  const channel = await CONNECTORS.mastodon(page, workspace.id);

  await page.goto(`/w/${workspace.id}/posts/new`);
  await pickerRow(page, channel).click();
  await page.getByTestId("composer-base").fill(TEXT);
  await page.getByTestId("schedule-when").fill(localWhen(120));
  await page.getByTestId("schedule-submit").click();
  await expect(page.getByTestId("schedule-done")).toBeVisible();
  await page.getByTestId("schedule-open").click();
  await page.waitForURL(/\/posts\/[0-9a-f-]{36}$/);
  expect(await sentWithText(), "nothing is sent before its time").toBe(0);

  await expect
    .poll(
      async () => {
        await page.reload();
        await page.getByTestId("post-target").first().waitFor();
        return (await targetWords(page)).every((word) => word === "published");
      },
      { timeout: SCHEDULED_WAIT_MS, intervals: [5000] },
    )
    .toBe(true);
  expect(await sentWithText(), "the post is stored once").toBe(1);
  expect(await errorLeaks(errors), "no error body holds a secret").toEqual([]);
});
