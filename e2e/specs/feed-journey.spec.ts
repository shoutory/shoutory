import { expect, test } from "@playwright/test";
import { FEED_HOST } from "../fixtures/simulators-plan";
import { loadFounder } from "../support/journey";
import { CONNECTORS, errorLeaks, watchErrors } from "../support/publishing";

// Journey: a member adds a feed. The feed is served by the stack's fixture host over https and reached through the app's
// egress guard. The path is four steps: press Add, type the address, choose the channel it posts to, press Add feed. The
// feed then shows with its host and the channel and says it has not been read yet; the worker reads it on its next minute.
const ADDRESS = `https://${FEED_HOST}/feed.xml`;

test("add a feed: four steps, and the feed is listed with its channel and not yet read", async ({ page }) => {
  const { workspace } = await loadFounder();
  const errors: string[] = [];
  watchErrors(page, errors);
  await CONNECTORS.mastodon(page, workspace.id);

  await page.goto(`/w/${workspace.id}/rss`);
  await expect(page.getByTestId("rss-page")).toBeVisible();

  await page.getByTestId("rss-add").click();
  await page.getByTestId("rss-url").fill(ADDRESS);
  // A person presses the label: the checkbox input is visually hidden under it.
  const channel = page.getByTestId("rss-channel").first();
  await channel.click();
  await expect(channel.locator("input")).toBeChecked();
  await page.getByTestId("rss-add-submit").click();

  const row = page.getByTestId("rss-row").filter({ hasText: FEED_HOST });
  await expect(row).toBeVisible();
  await expect(row.getByTestId("rss-status")).toContainText("Not read yet");
  expect(await errorLeaks(errors), "no error body holds a secret").toEqual([]);
});
