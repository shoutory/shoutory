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

// The week of the fixed answer holds its first post at 09:00. Only a browser gives the rows a height.
test("desk: a week opens with its first post's hour at the top of the region", async ({ browser }) => {
  const found = screenOf("calendar");
  const viewport = { width: 1280, height: 800 };
  const options = { audience: found.audience, locale: "en", theme: "light", viewport } as const;
  await inPage(browser, options, async (page) => {
    await openScreen(page, found, browser);
    const away = () =>
      page.getByTestId("calendar-grid").evaluate((region) => {
        const topOf = (time: string) =>
          region.querySelector(`[data-time="${time}"]`)?.getBoundingClientRect().top ?? Number.NaN;
        return Math.abs(region.scrollTop - (topOf("09:00:00") - topOf("00:00:00")));
      });
    await expect.poll(away).toBeLessThanOrEqual(1);
  });
});

// A card holds to its event's height: each part of it is wholly shown or wholly out of sight, and the time and the text
// are shown.
for (const locale of LOCALES) {
  test(`desk: no card of a week cuts a line in half (${locale})`, async ({ browser }) => {
    const found = screenOf("calendar");
    const options = { audience: found.audience, locale, theme: "light" as const, viewport: DESK };
    await inPage(browser, options, async (page) => {
      await openScreen(page, found, browser);
      const cards = await page.locator(".calendar-timed [data-testid='calendar-card']").evaluateAll((all) =>
        all.map((card) => {
          const box = card.getBoundingClientRect();
          const event = (card.closest(".calendar-timed") as HTMLElement).getBoundingClientRect();
          const parts = [...card.querySelectorAll("p, span[data-testid]")].map((part) => {
            const own = part.getBoundingClientRect();
            const shown = own.left < box.right - 1 && own.right > box.left + 1;
            return { shown, cut: shown && (own.bottom > box.bottom + 1 || own.top < box.top - 1) };
          });
          const text = card.querySelector("[data-testid='card-label']")?.getBoundingClientRect();
          const channel = card.querySelector("[data-testid='card-channel']")?.getBoundingClientRect();
          return {
            cut: parts.filter((part) => part.cut).length,
            outgrown: box.bottom > event.bottom + 1,
            textShown: text !== undefined && text.left < box.right - 1 && text.bottom <= box.bottom + 1,
            // Seen in the order it is read: the channel is never under the text.
            channelFirst: channel === undefined || text === undefined || channel.top < text.top,
          };
        }),
      );
      expect(cards.length).toBeGreaterThan(0);
      for (const card of cards)
        expect(card).toEqual({ cut: 0, outgrown: false, textShown: true, channelFirst: true });
    });
  });
}

// The dialog lists the newest hundred published posts, far more than a phone shows at once.
test("phone: the add-post dialog of a pool keeps its buttons in reach of a hundred posts", async ({
  browser,
}) => {
  const found = screenOf("evergreen");
  const options = { audience: found.audience, locale: "en", theme: "light", viewport: PHONE } as const;
  await inPage(browser, options, async (page) => {
    const data = Array.from({ length: 100 }, (_, at) => ({
      id: `0190a000-0000-7000-8000-${String(at).padStart(12, "0")}`,
      excerpt: `Published post ${at} with a line long enough to wrap in a narrow dialog`,
    }));
    await page.route("**/posts?status=published*", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ data, meta: { next_cursor: "more" } }),
      }),
    );
    await openScreen(page, found, browser);
    await page.getByTestId("evergreen-add-post").first().click();
    await expect(page.getByTestId("evergreen-post-choice")).toHaveCount(100);
    for (const id of ["evergreen-posts-more", "evergreen-post-submit"]) {
      await page.getByTestId(id).scrollIntoViewIfNeeded();
      await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
    }
    const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(wide).toBe(false);
  });
});

for (const width of [390, 360]) {
  for (const locale of LOCALES) {
    test(`phone: no control of the top bar covers another at ${width} (${locale})`, async ({ browser }) => {
      const found = screenOf("workspace");
      const viewport = { width, height: 844 };
      const options = { audience: found.audience, locale, theme: "light" as const, viewport };
      await inPage(browser, options, async (page) => {
        await openScreen(page, found, browser);
        await expect(page.getByTestId("bell")).toBeVisible();
        const bar = await page.locator("header").evaluate((header) => {
          const boxes = [...header.querySelectorAll("a, button")]
            .map((control) => control.getBoundingClientRect())
            .filter((box) => box.width > 1 && box.height > 1);
          const covered = boxes.filter((one, at) =>
            boxes
              .slice(at + 1)
              .some(
                (other) =>
                  one.left < other.right - 1 &&
                  other.left < one.right - 1 &&
                  one.top < other.bottom - 1 &&
                  other.top < one.bottom - 1,
              ),
          );
          const outside = boxes.filter((box) => box.left < 0 || box.right > window.innerWidth);
          return { covered: covered.length, outside: outside.length };
        });
        expect(bar).toEqual({ covered: 0, outside: 0 });
        const name = await page.getByTestId("switcher-workspace").boundingBox();
        expect(name?.width, "the room of the workspace's name").toBeGreaterThanOrEqual(128);
      });
    });
  }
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

// The pages of Settings stand beside the page at a desk and in one select under it, and neither widens the page.
for (const [width, beside] of [
  [390, false],
  [768, false],
  [1280, true],
] as const) {
  test(`settings at ${width}: its pages in a ${beside ? "list at the start side" : "select"}`, async ({
    browser,
  }) => {
    const found = screenOf("general");
    const viewport = { width, height: 900 };
    const options = { audience: found.audience, locale: "en", theme: "light", viewport } as const;
    await inPage(browser, options, async (page) => {
      await openScreen(page, found, browser);
      await expect(page.getByTestId("settings-page")).toHaveCount(beside ? 0 : 1);
      await expect(page.getByTestId("tab-general")).toHaveCount(beside ? 1 : 0);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBe(0);
    });
  });
}

// A grid of cards fills its width, and the cards that share a row end level.
for (const screen of ["channels", "ideas"]) {
  for (const width of [390, 768, 1280]) {
    test(`${screen} at ${width}: no sideways scroll, and the cards of a row are as tall as each other`, async ({
      browser,
    }) => {
      const found = screenOf(screen);
      const viewport = { width, height: 900 };
      const options = { audience: found.audience, locale: "en", theme: "light", viewport } as const;
      await inPage(browser, options, async (page) => {
        await openScreen(page, found, browser);
        const grid = page.locator("main ul.grid").first();
        await expect(grid).toBeVisible();
        const seen = await grid.evaluate((list) => {
          const rows = new Map<number, number[]>();
          for (const card of list.children) {
            const { y, height } = card.getBoundingClientRect();
            rows.set(Math.round(y), [...(rows.get(Math.round(y)) ?? []), Math.round(height)]);
          }
          return {
            uneven: [...rows.values()].filter((heights) => new Set(heights).size > 1),
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(seen).toEqual({ uneven: [], overflow: 0 });
      });
    });
  }
}
