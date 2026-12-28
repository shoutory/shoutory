import { expect, type Page, test } from "@playwright/test";
import { inPage, openScreen, qualityRun, axeViolations as violations } from "../support/quality";
import type { Locale, Theme } from "../support/screens";
import {
  DIALOGS,
  ERROR_PAGES,
  LOCALES,
  message,
  openErrorPage,
  openShareGate,
  openStepUp,
  SCREENS,
  SHARE_GATE_STATES,
  THEMES,
} from "../support/screens";

const DIRECTIONS = { en: "ltr", ar: "rtl" } as const;

// A title that names a record (`Archive <0>{name}</0>?`) matches with any text where its placeholders are. The name the
// browser gives has a plain space where the message holds a no-break one, so any space matches any space.
const titled = (text: string): RegExp =>
  new RegExp(
    `^${text
      .split(/<\d+>\{\w+\}<\/\d+>|\{\w+\}/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"))
      .join(".+")}$`,
  );

async function expectCell(page: Page, locale: Locale, theme: Theme): Promise<void> {
  const html = page.locator("html");
  await expect(html).toHaveAttribute("lang", locale);
  await expect(html).toHaveAttribute("dir", DIRECTIONS[locale]);
  await expect(html).toHaveAttribute("data-theme", theme);
}

// The step-up dialog has three modes, which the screens' dialog table shows only in its first. Each is scanned on the
// narrowest screen and in Arabic, where its field and switch are tightest.
const STEP_UP_MODES = [
  ["password", "auth.step_up.title", "stepup-password"],
  ["code", "auth.step_up.title_code", "stepup-code"],
  ["recovery", "auth.step_up.title_code", "stepup-code"],
] as const;

for (const [mode, titleId, fieldId] of STEP_UP_MODES) {
  test(`axe finds no violation on the step-up dialog in ${mode} mode (390 px, ar)`, async ({ browser }) => {
    const screen = SCREENS.find((entry) => entry.id === "flags");
    if (!screen) throw new Error("no flags screen");
    const viewport = { width: 390, height: 844 };
    await inPage(browser, { audience: "founder", locale: "ar", theme: "light", viewport }, async (page) => {
      await openScreen(page, screen, browser);
      await openStepUp(page, (await qualityRun(browser)).context, mode);
      await expect(page.getByRole("dialog", { name: message(titleId, "ar") })).toBeVisible();
      await expect(page.getByTestId(fieldId)).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });
  });
}

// The panel of the bell, opened over a screen that lists two notices, on the narrowest screen in Arabic and the dark theme.
test("axe finds no violation on the open notification panel (390 px, ar, dark)", async ({ browser }) => {
  const screen = SCREENS.find((entry) => entry.id === "notifications");
  if (!screen) throw new Error("no notifications screen");
  const viewport = { width: 390, height: 844 };
  await inPage(browser, { audience: "founder", locale: "ar", theme: "dark", viewport }, async (page) => {
    await openScreen(page, screen, browser);
    await page.getByTestId("bell").click();
    await expect(page.getByRole("dialog", { name: message("notices.title", "ar") })).toBeVisible();
    await expect(page.getByTestId("bell-read-all")).toBeVisible();
    expect(await violations(page)).toEqual([]);
  });
});

// A wider bell wraps the top bar and moves the page when the count arrives.
for (const locale of LOCALES) {
  for (const width of [320, 390]) {
    test(`a large unread count moves nothing on the page (${width} px, ${locale})`, async ({ browser }) => {
      const screen = SCREENS.find((entry) => entry.id === "notifications");
      if (!screen) throw new Error("no notifications screen");
      const viewport = { width, height: 844 };
      await inPage(browser, { audience: "founder", locale, theme: "light", viewport }, async (page) => {
        await openScreen(page, screen, browser);
        let answer: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
          answer = resolve;
        });
        await page.route("**/api/v1/workspaces/*/notifications/count", async (route) => {
          await held;
          await route.fulfill({ json: { data: { unread: 1234 } } });
        });
        await page.reload();
        const bell = page.getByTestId("bell");
        const count = page.getByTestId("bell-count");
        await expect(bell).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        const before = [await bell.boundingBox(), (await page.locator("#main").boundingBox())?.y];
        answer();
        await expect(count).toContainText("99+");
        expect([await bell.boundingBox(), (await page.locator("#main").boundingBox())?.y]).toEqual(before);
        const [button, number] = [await bell.boundingBox(), await count.locator("> span").boundingBox()];
        if (!button || !number) throw new Error("the bell or its number has no box");
        expect(number.x).toBeGreaterThanOrEqual(button.x);
        expect(number.x + number.width).toBeLessThanOrEqual(button.x + button.width);
      });
    });
  }
}

// The all-clients screens and the channel's own screen, whose tables turn into cards on the narrowest screen.
for (const id of [
  "all-clients",
  "all-clients-calendar",
  "all-clients-approvals",
  "all-clients-channels",
  "channel-detail",
]) {
  test(`axe finds no violation on the ${id} screen (390 px, ar, dark)`, async ({ browser }) => {
    const screen = SCREENS.find((entry) => entry.id === id);
    if (!screen) throw new Error(`no ${id} screen`);
    const viewport = { width: 390, height: 844 };
    await inPage(browser, { audience: "founder", locale: "ar", theme: "dark", viewport }, async (page) => {
      await openScreen(page, screen, browser);
      await expectCell(page, "ar", "dark");
      expect(await violations(page)).toEqual([]);
    });
  });
}

// The gate of a share link, before it is opened and after each way the open can end, on the narrowest screen.
for (const locale of LOCALES) {
  for (const kind of ["calendar", "preview", "connect"] as const) {
    for (const state of SHARE_GATE_STATES) {
      test(`axe finds no violation on the ${kind} link gate in its ${state} state (390 px, ${locale})`, async ({
        browser,
      }) => {
        const viewport = { width: 390, height: 844 };
        await inPage(browser, { audience: "signed-out", locale, theme: "light", viewport }, async (page) => {
          await openShareGate(page, kind, state);
          await expectCell(page, locale, "light");
          expect(await violations(page)).toEqual([]);
        });
      });
    }
  }
}

for (const locale of LOCALES) {
  for (const theme of THEMES) {
    const cell = `${locale}, ${theme}`;
    const options = (audience: "signed-out" | "founder") => ({ audience, locale, theme });

    for (const screen of SCREENS) {
      test(`axe finds no violation on the ${screen.id} screen (${cell})`, async ({ browser }) => {
        await inPage(browser, options(screen.audience), async (page) => {
          await openScreen(page, screen, browser);
          await expectCell(page, locale, theme);
          expect(await violations(page)).toEqual([]);
        });
      });
    }

    for (const error of ERROR_PAGES) {
      test(`axe finds no violation on the ${error.id} page (${cell})`, async ({ browser }) => {
        await inPage(browser, options("signed-out"), async (page) => {
          await openErrorPage(page, error);
          // The page must be the error page, not a fallback that happens to pass the scan.
          await expect(page).toHaveTitle(`${message(error.titleId, locale)} - Shoutory`);
          await expectCell(page, locale, theme);
          expect(await violations(page)).toEqual([]);
        });
      });
    }

    for (const dialog of DIALOGS) {
      test(`axe finds no violation on the ${dialog.id} dialog (${cell})`, async ({ browser }) => {
        const screen = SCREENS.find((entry) => entry.id === dialog.screen);
        if (!screen) throw new Error(`no screen ${dialog.screen}`);
        await inPage(browser, options(screen.audience), async (page) => {
          await openScreen(page, screen, browser);
          await dialog.open(page, (await qualityRun(browser)).context);
          await expect(
            page.getByRole(dialog.role ?? "dialog", { name: titled(message(dialog.titleId, locale)) }),
          ).toBeVisible();
          await expectCell(page, locale, theme);
          expect(await violations(page)).toEqual([]);
        });
      });
    }
  }
}
