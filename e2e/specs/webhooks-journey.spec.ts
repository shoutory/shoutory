import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { BRANDING_SENDER_DOMAIN, loadFounder } from "../support/journey";
import { TICK_WAIT_MS } from "../support/publishing";
import { type Locale, message, setPreferences } from "../support/screens";
import { APP_ORIGIN } from "../support/stack";

// K-05 and K-06 on the production image: the founder adds an endpoint from the grouped picker by keyboard, sees the
// secret once, sends a test event to an address that does not resolve, sees the offline and unclear states, reads the
// failed delivery of a new draft in the log, sends it again, and deletes the endpoint.
test.describe.configure({ mode: "serial" });

// The stack's resolver knows no such name. It sits under a domain the run's check of outside lookups already expects.
const ADDRESS = `https://hooks.${BRANDING_SENDER_DOMAIN}/in`;
const FIRST_EVENT = "operation.published";
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };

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

// A test send leaves no log entry, so the event is a draft with no channel, removed again so later pictures hold none.
async function createDraft(page: Page, workspace: string) {
  const posts = `/api/v1/workspaces/${workspace}/posts`;
  const made = await page.request.post(posts, {
    headers: { ...WEB_CLIENT, "idempotency-key": randomUUID() },
    data: { draft: { variants: [] } },
  });
  expect(made.status()).toBe(201);
  const { data } = (await made.json()) as { data: { id: string; version_id: string } };
  return async () => {
    const removed = await page.request.delete(`${posts}/${data.id}`, {
      headers: { ...WEB_CLIENT, "idempotency-key": randomUUID(), "if-match": `"${data.version_id}"` },
    });
    expect(removed.status()).toBe(204);
  };
}

// The worker sends after its next tick, and the screen reads the log once per visit.
async function reloadUntilShown(page: Page, row: Locator) {
  await expect(async () => {
    await page.reload();
    await expect(row).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: TICK_WAIT_MS, intervals: [3_000] });
}

async function readLogAndSendAgain(page: Page, workspace: string, locale: Locale) {
  const removeDraft = await createDraft(page, workspace);
  await page.getByTestId("webhook-row").getByTestId("webhook-log").click();
  await page.waitForURL(/\/settings\/webhooks\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("delivery-address")).toHaveText(ADDRESS);

  const failed = page.locator('[data-testid="delivery-row"][data-status="failed"]').first();
  await reloadUntilShown(page, failed);
  await expect(failed.getByTestId("delivery-class")).toContainText(message("webhooks.test.dns", locale));

  const event = await failed.getAttribute("data-event-id");
  const attempts = page.locator(`[data-testid="delivery-row"][data-event-id="${event}"]`);
  const numbers = await attempts.evaluateAll((rows) =>
    rows.map((row) => Number(row.getAttribute("data-attempt"))),
  );
  await failed.getByTestId("delivery-redeliver").click();
  await page.getByRole("dialog").getByTestId("confirm-run").click();
  await expect(page.getByTestId("delivery-queued")).toBeVisible();
  const next = Math.max(...numbers) + 1;
  await reloadUntilShown(page, attempts.and(page.locator(`[data-attempt="${next}"]`)));
  await removeDraft();
  await page.goto(`/w/${workspace}/settings/webhooks`);
}

for (const locale of ["en", "ar"] as const) {
  test(`K-05 adds and tests an endpoint, K-06 sends a delivery again (${locale})`, async ({ page }) => {
    test.setTimeout(TICK_WAIT_MS * 3);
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
    await readLogAndSendAgain(page, founder.workspace.id, locale);

    await row.getByTestId("webhook-delete").click();
    await page.getByRole("dialog").getByTestId("confirm-run").click();
    await expect(page.getByTestId("webhook-row")).toHaveCount(0);
    await expect(page.getByText(message("webhooks.empty_title", locale))).toBeVisible();
  });
}
