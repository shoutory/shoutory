import { expect, test } from "@playwright/test";
import { expectLayoutFits, expectNoErrorPanel } from "../support/visual";

// The two checks every picture passes through, each shown to fail on a planted fault and to pass without it.
const PAGES = [
  { fault: "a page wider than its screen", body: '<div style="width: 2000px">wide</div>', says: /px wide/ },
  {
    fault: "a word wider than its box",
    body: '<p style="width: 20px">unbrokenword</p>',
    says: /a word wider than its box/,
  },
  {
    fault: "a short word on two lines",
    body: '<p style="width: 60px; overflow-wrap: anywhere">unbrokenword</p>',
    says: /a word broken over two lines, p: "unbrokenword"/,
  },
  {
    fault: "a piece of a hyphened word on two lines",
    body: '<p style="width: 60px; overflow-wrap: anywhere">read-unbrokenword</p>',
    says: /a word broken over two lines, p: "unbrokenword"/,
  },
];
// What the word measure lets through: two words on two lines, a line broken after a hyphen, a word too long to be
// asked to stay whole, and a piece with a digit, which is a part of an id or a number.
const FITS = [
  "<p>fits</p>",
  '<p style="width: 20px">9d07a4c1e8f3</p>',
  '<p style="width: 20px; overflow-wrap: anywhere">4c6f-b5e2</p>',
  '<p style="width: 60px">two words</p>',
  '<p style="width: 60px">read-only</p>',
  `<p style="width: 60px; overflow-wrap: anywhere">${"long".repeat(8)}</p>`,
];

for (const width of [390, 768, 1440]) {
  test(`the layout check fails on a planted fault at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    for (const body of FITS) {
      await page.setContent(body);
      await expectLayoutFits(page, "planted", []);
    }
    for (const { fault, body, says } of PAGES) {
      await page.setContent(body);
      await expect(expectLayoutFits(page, "planted", []), fault).rejects.toThrow(says);
    }
  });
}

test("the picture check fails on a planted error panel", async ({ page }) => {
  await page.setContent('<div role="alert">a field is refused</div>');
  await expectNoErrorPanel(page, "planted");
  await page.setContent("<div data-error-panel>planted failure</div>");
  await expect(expectNoErrorPanel(page, "planted")).rejects.toThrow(/planted failure/);
});
