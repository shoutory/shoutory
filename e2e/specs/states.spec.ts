import { expect, test } from "@playwright/test";
import { axeViolations, inPage, openScreen } from "../support/quality";
import { expectNoPolicyViolation, SCREENS } from "../support/screens";
import { intoState, statesOf } from "../support/states";

// The error, empty, denied and offline states of every screen, made by answering the screen's reads (or the browser's
// connection) instead of building each state in the app. A state has no copy of its own to match here: it must draw a
// page with a heading or an alert, show no raw failure, pass the accessibility scan, and, offline, say so.
for (const screen of SCREENS) {
  for (const state of statesOf(screen)) {
    test(`the ${screen.id} screen in its ${state} state stays readable and passes axe`, async ({
      browser,
    }) => {
      await inPage(browser, { audience: screen.audience, locale: "en", theme: "light" }, async (page) => {
        await openScreen(page, screen, browser);
        await intoState(page, state);
        await expect(page.locator("h1, [role=alert]").first()).toBeVisible();
        const text = (await page.locator("body").innerText()).toLowerCase();
        for (const raw of ["[object ", "undefined", "typeerror", "stack trace", "internal_error"]) {
          expect(text, `the page shows "${raw}"`).not.toContain(raw);
        }
        if (state === "offline" && screen.audience === "founder") {
          await expect(page.getByText(/you are offline/i).first()).toBeVisible();
        }
        await expectNoPolicyViolation(page);
        expect(await axeViolations(page)).toEqual([]);
      });
    });
  }
}
