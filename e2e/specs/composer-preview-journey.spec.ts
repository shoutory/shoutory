import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { FEED_HOST } from "../fixtures/simulators-plan";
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
import { setPreferences } from "../support/screens";

// Journey: one post, a video behind a content warning on Mastodon and a link card on Bluesky. The writer previews
// both, then reads the preview again and schedules in Arabic at phone width, and the simulators are sent what was shown.
const LINK = `https://${FEED_HOST}/article`;
const TEXT = `A film and a page ${LINK}`;
const WARNING = "Spoilers ahead";
const FILM = {
  name: "film.mp4",
  mimeType: "video/mp4",
  buffer: readFileSync("apps/api/test/fixtures/h264.mp4"),
};
const PHONE = { width: 390, height: 844 };

const field = (page: Page, id: string) => page.getByTestId(id);
const cardOf = (page: Page, channel: string) => field(page, "preview-card").filter({ hasText: channel });
const channelTab = (page: Page, at: number) => field(page, "tab-channel").nth(at);

async function channelName(page: Page, at: number): Promise<string> {
  return (await channelTab(page, at).textContent())?.trim() ?? "";
}

/** The video behind a warning on the first channel. */
async function writeFilm(page: Page): Promise<void> {
  await channelTab(page, 0).click();
  const chooser = page.waitForEvent("filechooser");
  await field(page, "media-upload").click();
  await (await chooser).setFiles(FILM);
  await expect(field(page, "media-state")).toHaveText("Ready", { timeout: TICK_WAIT_MS });
  await field(page, "setting-spoiler_text").fill(WARNING);
}

/** The card of the link on the second channel. */
async function writeCard(page: Page): Promise<void> {
  await channelTab(page, 1).click();
  await field(page, "card-pick").click();
  await expect(field(page, "card-title")).toHaveValue("Fixture article");
}

/** What both networks' previews show: the film only once the warning is opened, and the card with its picture. */
async function expectPreview(page: Page, warned: string, carded: string): Promise<void> {
  const film = cardOf(page, warned);
  await expect(film).toContainText(WARNING);
  await expect(film.locator("video")).toHaveCount(0);
  await film.getByTestId("preview-cover").click();
  await expect(film.locator("video")).toBeVisible();
  // The browser's own player read the file: it knows how long the film is.
  await expect
    .poll(() => film.locator("video").evaluate((video: HTMLVideoElement) => video.duration || 0))
    .toBeGreaterThan(0);
  await expect(cardOf(page, carded).getByTestId("link-card")).toContainText("Fixture article");
  await expect(cardOf(page, carded).getByTestId("link-card").locator("img")).toBeVisible();
}

async function expectNoSideScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

/** The preview again in Arabic on a phone, where the post is then scheduled and followed until both are sent. */
async function scheduleInArabic(page: Page, warned: string, carded: string): Promise<void> {
  const editor = page.url();
  await setPreferences(page, "ar", "light");
  await page.setViewportSize(PHONE);
  await page.goto(editor);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(field(page, "preview-card")).toHaveCount(2);
  await expectPreview(page, warned, carded);
  await expectNoSideScroll(page);
  await test.info().attach("preview-ar-390", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await field(page, "schedule-when").fill(localWhen(120));
  await field(page, "schedule-submit").click();
  await expect(field(page, "schedule-done")).toBeVisible();
  await expectNoSideScroll(page);
  await field(page, "schedule-open").click();
  await page.waitForURL(/\/posts\/[0-9a-f-]{36}$/);
  await expect
    .poll(
      async () => {
        await page.reload();
        await field(page, "post-target").first().waitFor();
        return (await targetWords(page)).filter((word) => word === "published").length;
      },
      { timeout: TICK_WAIT_MS * 2, intervals: [3000] },
    )
    .toBe(2);
}

test("preview a warned video and a link card, schedule both, and the networks get them", async ({ page }) => {
  const { workspace } = await loadFounder();
  const errors: string[] = [];
  watchErrors(page, errors);
  await setPreferences(page, "en", "light");
  const mastodon = await CONNECTORS.mastodon(page, workspace.id);
  const bluesky = await CONNECTORS.bluesky(page, workspace.id);

  await page.goto(`/w/${workspace.id}/posts/new`);
  await pickerRow(page, mastodon).click();
  await pickerRow(page, bluesky).click();
  await field(page, "composer-base").fill(TEXT);
  await writeFilm(page);
  await writeCard(page);

  await field(page, "tab-all").click();
  const [warned, carded] = [await channelName(page, 0), await channelName(page, 1)];
  await expectPreview(page, warned, carded);
  await page.waitForURL(/\/posts\/[0-9a-f-]{36}\/edit$/);
  await expect(field(page, "save-indicator")).toHaveAttribute("data-state", "saved");
  await scheduleInArabic(page, warned, carded);

  const stored = await seen();
  expect(stored.mastodon.stored).toContainEqual(
    expect.objectContaining({ text: TEXT, spoilerText: WARNING, mediaIds: [expect.any(String)] }),
  );
  expect(stored.bluesky.stored).toContainEqual(
    expect.objectContaining({ text: TEXT, embed: "app.bsky.embed.external" }),
  );
  expect(await errorLeaks(errors), "no error body holds a secret").toEqual([]);
});
