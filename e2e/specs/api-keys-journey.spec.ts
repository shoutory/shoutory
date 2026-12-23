import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { refreshStepUp } from "../support/quality";
import { setPreferences } from "../support/screens";

// The founder makes a key on the API keys screen and the key is shown once: the dialog cannot be closed before the box
// is ticked, the list then holds the prefix and never the key, a session route refuses the key as a credential, and
// revoking says what stops. It runs in the founder's workspace and revokes the key it made, so no later screen changes.
test.describe.configure({ mode: "serial" });

const KEY_SHAPE = /^shy_[A-Z2-7]{16}_[A-Za-z0-9_-]{49}$/;

async function openDialog(page: Page, workspace: string): Promise<void> {
  await page.goto(`/w/${workspace}/settings/api-keys`);
  await page.getByTestId("key-new").click();
  await expect(page.getByTestId("key-name")).toBeVisible();
}

test("a key is shown once, held until it is saved, and left out of the list", async ({ page, request }) => {
  const founder = await loadFounder();
  const workspace = founder.workspace.id;
  await setPreferences(page, "en", "light");
  await openDialog(page, workspace);
  await page.getByTestId("key-name").fill(`E2E ${founder.account.tag}`);
  await refreshStepUp(page, founder.secret);
  await page.getByTestId("key-create").click();

  await page.getByTestId("key-show").click();
  const secret = (await page.getByTestId("key-secret").textContent()) ?? "";
  expect(secret).toMatch(KEY_SHAPE);
  await expect(page.getByTestId("key-done")).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("key-secret")).toBeVisible();

  await page.getByTestId("key-saved").click();
  await page.getByTestId("key-done").click();
  await expect(page.getByTestId("key-secret")).toBeHidden();
  const row = page.getByTestId("key-row").first();
  await expect(row.getByTestId("key-prefix")).toHaveText(secret.slice(0, 10));
  expect(await page.content()).not.toContain(secret);

  // A route that serves the web app never takes a key in place of the session.
  const refused = await request.get(`/api/v1/workspaces/${workspace}/api-keys`, {
    headers: { authorization: `Bearer ${secret}` },
  });
  expect(refused.status()).toBe(401);

  await row.locator('[data-testid^="key-revoke-"]').click();
  const confirm = page.getByRole("dialog");
  await expect(confirm.getByTestId("confirm-run")).toBeVisible();
  await confirm.getByTestId("confirm-run").click();
  await expect(page.getByTestId("key-row").first()).toHaveAttribute("data-state", "revoked");
});

test("a failed create keeps the form open and shows no key", async ({ page }) => {
  const founder = await loadFounder();
  await setPreferences(page, "en", "light");
  await page.route("**/api/v1/organizations/*/api-keys", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "server_error", message: "x", requestId: "r" } }),
    }),
  );
  await openDialog(page, founder.workspace.id);
  await page.getByTestId("key-name").fill("never made");
  await refreshStepUp(page, founder.secret);
  await page.getByTestId("key-create").click();
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  await expect(page.getByTestId("key-secret")).toHaveCount(0);
  await expect(page.getByTestId("key-name")).toBeVisible();
});

test("the screen reads right to left in Arabic", async ({ page }) => {
  const founder = await loadFounder();
  await setPreferences(page, "ar", "light");
  await page.goto(`/w/${founder.workspace.id}/settings/api-keys`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByTestId("key-new")).toBeVisible();
});
