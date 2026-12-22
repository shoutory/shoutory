import { expect, test } from "@playwright/test";
import { BRAND_PRIMARY, fillBrand, saveBranding } from "../support/branding";
import { founderClient } from "../support/journey";
import { expectNoPolicyViolation } from "../support/screens";

// The preview sets its colour tokens one by one on the style object, which the page's policy (`style-src 'self'`)
// allows; a style attribute written as text would be refused and the preview would stay in the default colours.
test("O-08 preview shows the portal in Arabic with the brand tokens", async ({ page }) => {
  const { organization } = await founderClient(page);
  await page.goto(`/o/${organization}/branding`);

  await fillBrand(page);
  await page.getByTestId("branding-preview-ar").click();

  const preview = page.getByTestId("branding-preview");
  await expect(preview).toHaveAttribute("dir", "rtl");
  await expect(preview).toHaveAttribute("lang", "ar");
  await expect(preview).toContainText("Agency Sample");
  const background = await preview
    .locator(".bg-primary")
    .first()
    .evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(background).toBe("rgb(11, 95, 209)");
  await expectNoPolicyViolation(page);
});

// Journey: an Admin uploads a logo, saves the branding with a sender, checks the sender (the stack's DNS answers nothing,
// so the missing records are named), and a client who opens a calendar link sees the logo and the colours under the real
// policy.
test("O-08 save, sender check and the brand on a client's share page", async ({ page, request, browser }) => {
  const { id: workspace, organization } = await founderClient(page);
  await saveBranding(page, request, { workspace, organization });
  await expect(page.getByTestId("branding-record-ownership")).toContainText("missing");
  await expect(page.getByTestId("branding-sender-panel")).toContainText("Not verified yet");

  await page.goto(`/w/${workspace}/settings/share-links`);
  await page.getByTestId("make-calendar-link").click();
  await page.getByTestId("client-link-create").click();
  const link = await page.getByTestId("client-link-address").inputValue();
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const client = await context.newPage();
  await client.goto(link);
  await client.getByTestId("share-open").click();
  const logo = client.locator("main img");
  await expect(logo).toBeVisible();
  await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  const primary = await client
    .locator("div.contents")
    .first()
    .evaluate((element) => (element as HTMLElement).style.getPropertyValue("--color-primary"));
  expect(primary).toBe(BRAND_PRIMARY);
  await expectNoPolicyViolation(client);
  await context.close();
});
