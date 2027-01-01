import { expect, type Page, test } from "@playwright/test";
import { inPage, openScreen } from "../support/quality";
import { LOCALES, SCREENS } from "../support/screens";

const DESK = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const screenOf = (id: string) => {
  const screen = SCREENS.find((one) => one.id === id);
  if (screen === undefined) throw new Error(`no screen ${id} in the catalogue`);
  return screen;
};

// A button's width against its column: the card or section that holds it, since a wrapper may be as narrow as it is.
const shareOfColumn = (page: Page, id: string) =>
  page
    .getByTestId(id)
    .first()
    .evaluate((button) => {
      const column = button.closest("li, article, section, main") as HTMLElement;
      return button.getBoundingClientRect().width / column.getBoundingClientRect().width;
    });

for (const [screen, button] of [
  ["channels", "card-check"],
  ["channels", "card-reconnect"],
  ["danger", "deletion-open"],
  ["post-detail", "comment-on-selection"],
] as const) {
  test(`desk: the ${button} button takes its own width, not its column's`, async ({ browser }) => {
    const found = screenOf(screen);
    const options = { audience: found.audience, locale: "en", theme: "light", viewport: DESK } as const;
    await inPage(browser, options, async (page) => {
      await openScreen(page, found, browser);
      await expect(page.getByTestId(button).first()).toBeVisible();
      expect(await shareOfColumn(page, button)).toBeLessThan(0.9);
    });
  });
}

for (const locale of LOCALES) {
  test(`phone: a client can answer from the first screen of a long post (${locale})`, async ({ browser }) => {
    const found = screenOf("portal-request");
    const options = { audience: found.audience, locale, theme: "light" as const, viewport: PHONE };
    await inPage(browser, options, async (page) => {
      await openScreen(page, found, browser);
      // A post several screens long, whatever the words of the fixed answer.
      await page
        .getByTestId("portal-variant")
        .first()
        .evaluate((post) => {
          (post as HTMLElement).style.minHeight = "3000px";
          window.scrollTo(0, 0);
        });
      await expect(page.getByTestId("portal-approve")).toBeInViewport({ ratio: 1 });
      await expect(page.getByTestId("portal-request-changes")).toBeInViewport({ ratio: 1 });
    });
  });

  test(`desk: the fields of the media filter row stand level (${locale})`, async ({ browser }) => {
    const found = screenOf("media");
    const options = { audience: found.audience, locale, theme: "light" as const, viewport: DESK };
    await inPage(browser, options, async (page) => {
      await openScreen(page, found, browser);
      // A search field's box is the part around its input, which carries the border; a select's is its button.
      const boxOf = (id: string) =>
        page.getByTestId(id).evaluate((control) => {
          const box = control.tagName === "INPUT" ? (control.parentElement as HTMLElement) : control;
          const { y, height } = box.getBoundingClientRect();
          return { y, height };
        });
      const search = await boxOf("media-search");
      for (const id of ["media-tag-filter", "media-type"]) {
        const other = await boxOf(id);
        expect(Math.abs(other.y - search.y), `${id} starts level`).toBeLessThanOrEqual(1);
        expect(Math.abs(other.height - search.height), `${id} is as tall`).toBeLessThanOrEqual(1);
      }
    });
  });
}
