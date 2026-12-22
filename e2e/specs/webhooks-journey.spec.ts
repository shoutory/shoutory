import { expect, type Page, test } from "@playwright/test";
import { BRANDING_SENDER_DOMAIN, loadFounder } from "../support/journey";
import { type Locale, message, setPreferences } from "../support/screens";

// K-05 on the production image: the founder adds an endpoint from the grouped picker by keyboard, sees the secret once,
// sends a test event to an address that does not resolve, sees the offline and unclear states, and deletes it.
test.describe.configure({ mode: "serial" });

// The stack's resolver knows no such name. It sits under a domain the run's check of outside lookups already expects.
const ADDRESS = `https://hooks.${BRANDING_SENDER_DOMAIN}/in`;
const FIRST_EVENT = "operation.published";

async function addByKeyboard(page: Page, address: string) {
  await page.getByTestId("webhook-new").focus();
  await page.keyboard.press("Enter");
  await page.getByTestId("webhook-url").fill(address);
  await page.getByTestId("webhook-select-all").focus();
  await page.keyboard.press("Enter");
  const first = page.getByTestId(`webhook-event-${FIRST_EVENT}`).getByRole("checkbox");
  await expect(first).toBeChecked();
  await first.focus();
  await page.keyboard.press("Space");
  await expect(first).not.toBeChecked();
  await page.getByTestId("webhook-save").focus();
  await page.keyboard.press("Enter");
}

async function closeSecret(page: Page) {
  const secret = page.getByTestId("webhook-secret");
  const shown = (await secret.textContent()) ?? "";
  expect(shown.length).toBeGreaterThan(20);
  await page.getByTestId("webhook-stored").click();
  await page.getByTestId("webhook-secret-done").click();
  await expect(secret).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(shown);
}

async function offlineAndUnclear(page: Page, locale: Locale) {
  const row = page.getByTestId("webhook-row");
  await page.context().setOffline(true);
  await expect(row.getByTestId("webhook-test")).toHaveAttribute("aria-disabled", "true");
  await page.context().setOffline(false);
  await page.route("**/webhook-endpoints/*/test", (route) => route.abort("failed"));
  await row.getByTestId("webhook-test").click();
  await expect(row.getByRole("alert")).toContainText(message("webhooks.test.unknown.what", locale));
  await expect(row.getByTestId("webhook-outcome")).toHaveCount(0);
  await page.unroute("**/webhook-endpoints/*/test");
}

for (const locale of ["en", "ar"] as const) {
  test(`K-05 adds, tests and deletes an endpoint (${locale})`, async ({ page }) => {
    const founder = await loadFounder();
    await setPreferences(page, locale, "light");
    await page.goto(`/w/${founder.workspace.id}/settings/webhooks`);
    await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
    await expect(page.locator("h1")).toHaveText(message("webhooks.title", locale));
    await addByKeyboard(page, ADDRESS);
    await closeSecret(page);

    const row = page.getByTestId("webhook-row");
    await expect(row.getByTestId("webhook-address")).toHaveText(ADDRESS);
    await expect(row.getByTestId("webhook-event-list")).not.toContainText(FIRST_EVENT);
    await row.getByTestId("webhook-test").click();
    await expect(row.getByTestId("webhook-outcome")).toHaveAttribute("data-class", "dns");
    await expect(row.getByTestId("webhook-outcome")).toContainText(message("webhooks.test.dns", locale));
    await offlineAndUnclear(page, locale);

    await row.getByTestId("webhook-delete").click();
    await page.getByRole("dialog").getByTestId("confirm-run").click();
    await expect(page.getByTestId("webhook-row")).toHaveCount(0);
    await expect(page.getByText(message("webhooks.empty_title", locale))).toBeVisible();
  });
}
