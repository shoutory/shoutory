import { readFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import {
  createMember,
  FOUNDER_STATE,
  founderClient,
  memberHeaders,
  signInWithCode,
} from "../support/journey";
import { expectNoPolicyViolation, setPreferences } from "../support/screens";

// A new editor of the founder's workspace lands on Today, uploads a video in the library, plays it and keeps it, on a
// phone, in each language.
type Locale = "ar" | "en";
const PHONE = { width: 390, height: 844 };
const FILM = readFileSync("apps/api/test/fixtures/h264.mp4");

const field = (page: Page, id: string) => page.getByTestId(id);

/** An editor the founder has just invited, signed in on a phone. */
async function newEditor(browser: Browser, locale: Locale) {
  const founder = await browser.newContext({ storageState: FOUNDER_STATE });
  const inviter = await founder.newPage();
  const workspace = await founderClient(inviter);
  const label = `library-${locale}`;
  const member = await createMember({ browser, inviter, label, workspaces: [workspace], role: "editor" });
  await founder.close();

  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: memberHeaders(label),
    viewport: PHONE,
  });
  const page = await context.newPage();
  await setPreferences(page, locale, "light");
  await signInWithCode(page, member.account, member.secret);
  return { context, page, workspace };
}

for (const locale of ["ar", "en"] as const) {
  test(`a new member uploads, plays and keeps a video (${locale})`, async ({ browser }) => {
    const { context, page, workspace } = await newEditor(browser, locale);
    await expect(page).toHaveURL(new RegExp(`/w/${workspace.id}$`));
    await expect(field(page, "today-next")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");

    await page.goto(`/w/${workspace.id}/media`);
    const chooser = page.waitForEvent("filechooser");
    await field(page, "media-upload").press("Enter");
    const name = `film-${locale}.mp4`;
    // Bytes after the last box are ignored by players; they make the two languages' files two files.
    await (await chooser).setFiles({
      name,
      mimeType: "video/mp4",
      buffer: Buffer.concat([FILM, Buffer.from(locale === "ar" ? [0, 0, 0, 8, 102, 114, 101, 101] : [])]),
    });
    await expect(field(page, "upload-entry")).toHaveAttribute("data-status", "done");
    const tile = field(page, "media-tile").filter({ hasText: name });
    await expect(tile.getByTestId("tile-state")).toHaveAttribute("data-state", "ready", { timeout: 90_000 });

    await tile.getByTestId("tile-link").click();
    await expect(field(page, "media-keep")).toBeChecked();
    const video = field(page, "detail-video");
    await video.evaluate((player: HTMLVideoElement) => {
      player.muted = true;
      return player.play();
    });
    await expect
      .poll(() => video.evaluate((player: HTMLVideoElement) => player.currentTime))
      .toBeGreaterThan(0);

    await field(page, "media-keep").click();
    await expect(field(page, "media-keep")).not.toBeChecked();
    await field(page, "media-keep").click();
    await expect(field(page, "media-keep")).toBeChecked();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);
    await expectNoPolicyViolation(page);
    await context.close();
  });
}
