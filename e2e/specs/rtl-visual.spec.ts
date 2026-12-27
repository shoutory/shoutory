import { expect, type Page, test } from "@playwright/test";
import { inPage, openScreen, qualityRun } from "../support/quality";
import { ERROR_PAGES, FIXED_NOW, LOCALES, openErrorPage, SCREENS, THEMES } from "../support/screens";
import {
  expectLayoutFits,
  expectNoErrorPanel,
  expectSameTwice,
  fixWorkspaceId,
  freezeVolatileValues,
  masksFor,
} from "../support/visual";

// The widths of the three layouts: the bottom bar, the collapsed rail and the full rail.
const SIZES = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
] as const;

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
}

// A screen that is meant to look loaded: every read has ended (no placeholder is busy), every image is decoded and the
// frames the library and the placeholders wait for have run, so nothing is left to change after the first draw.
async function settleLoaded(page: Page): Promise<void> {
  await settle(page);
  await page.waitForLoadState("networkidle");
  await page.locator('[aria-busy="true"]').first().waitFor({ state: "detached" });
  await page.evaluate(async () => {
    await Promise.all([...document.images].map((image) => image.decode().catch(() => undefined)));
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
}

async function shot(page: Page, name: string, masks: ReturnType<typeof masksFor>): Promise<void> {
  await expectSameTwice(page, name, masks, async (first, second) => {
    await test.info().attach(`${name}-draw-1.png`, { body: first, contentType: "image/png" });
    await test.info().attach(`${name}-draw-2.png`, { body: second, contentType: "image/png" });
  });
  await expectLayoutFits(page, name, masks);
  await expect(page).toHaveScreenshot(`${name}.png`, { animations: "disabled", caret: "hide", mask: masks });
}

for (const locale of LOCALES) {
  for (const theme of THEMES) {
    for (const viewport of SIZES) {
      const cell = `${viewport.width} px, ${locale}, ${theme}`;
      const name = (id: string) => `${id}-${viewport.width}-${locale}-${theme}`;

      for (const screen of SCREENS) {
        test(`visual: the ${screen.id} screen matches its baseline (${cell})`, async ({ browser }) => {
          await inPage(browser, { audience: screen.audience, locale, theme, viewport }, async (page) => {
            await freezeVolatileValues(page);
            await openScreen(page, screen, browser);
            await settleLoaded(page);
            if (screen.id === "developers") await fixWorkspaceId(page);
            if (!screen.asksForErrorPanel) await expectNoErrorPanel(page, name(screen.id));
            await shot(page, name(screen.id), masksFor(page, screen.id, screen.audience === "founder"));
          });
        });
      }

      for (const error of ERROR_PAGES) {
        test(`visual: the ${error.id} page matches its baseline (${cell})`, async ({ browser }) => {
          await inPage(browser, { audience: "signed-out", locale, theme, viewport }, async (page) => {
            await openErrorPage(page, error);
            await settleLoaded(page);
            await shot(page, name(error.id), []);
          });
        });
      }
    }
  }
}

// One screen per loading shape, held on its own list request while the shell around it loads, so the picture shows the
// placeholder in the frame it will fill. Arabic at desktop width, in both themes.
const POST = "0190a000-0000-7000-8000-0000000000f9";
const HELD = [
  [
    "posts",
    (w: string) => `/w/${w}/posts`,
    (path: string, w: string) => path.endsWith(`/workspaces/${w}/posts`),
  ],
  [
    "media",
    (w: string) => `/w/${w}/media`,
    (path: string, w: string) => path.endsWith(`/workspaces/${w}/media`),
  ],
  [
    "org-members",
    (_: string, o: string) => `/o/${o}/members`,
    (path: string, _: string, o: string) => path.endsWith(`/organizations/${o}/members`),
  ],
  [
    "general",
    (w: string) => `/w/${w}/settings/general`,
    (path: string, w: string) => path.endsWith(`/api/v1/workspaces/${w}`),
  ],
  [
    "post-detail",
    (w: string) => `/w/${w}/posts/${POST}`,
    (path: string, w: string) => path.endsWith(`/workspaces/${w}/posts/${POST}`),
  ],
  [
    "calendar",
    (w: string) => `/w/${w}/calendar`,
    (path: string, w: string) => path.endsWith(`/workspaces/${w}/calendar`),
  ],
] as const;

for (const theme of THEMES) {
  for (const [id, path, held] of HELD) {
    test(`visual: the loading-${id} screen matches its baseline (1440 px, ar, ${theme})`, async ({
      browser,
    }) => {
      const { context } = await qualityRun(browser);
      const viewport = { width: 1440, height: 900 };
      await inPage(browser, { audience: "founder", locale: "ar", theme, viewport }, async (page) => {
        await page.clock.setFixedTime(FIXED_NOW);
        await page.route(
          (url) => held(url.pathname, context.workspace, context.organization),
          () => new Promise<void>(() => undefined),
        );
        await page.goto(path(context.workspace, context.organization));
        // The page's own heading is what the route's pending frame never has, so waiting for it skips that frame.
        await page.locator("main h1").first().waitFor();
        await page.locator('main [role="status"][aria-busy="true"] [aria-hidden="true"]').first().waitFor();
        await settle(page);
        await shot(page, `loading-${id}-1440-ar-${theme}`, masksFor(page, id, true));
      });
    });
  }
}
