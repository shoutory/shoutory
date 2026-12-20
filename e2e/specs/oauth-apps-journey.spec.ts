import { expect, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { refreshStepUp } from "../support/quality";
import { setPreferences } from "../support/screens";

// K-08 on the production image: the founder registers an app, sees its client ID and the not verified mark, is refused
// a callback that is not allowed with the form kept, and deletes the app after the step-up. Arabic reads right to left.
test.describe.configure({ mode: "serial" });

const CALLBACK = "https://billing.customer.example.test/oauth/callback";

test("K-08 registers an app, lists it as not verified, and deletes it after the step-up", async ({
  page,
}) => {
  const founder = await loadFounder();
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${founder.workspace.id}/settings/oauth-apps`);
  await expect(page.locator("h1")).toHaveText("OAuth apps");
  await page.getByTestId("oauth-app-new").click();
  await page.getByTestId("oauth-app-name").fill(`E2E ${founder.account.tag}`);
  await page.getByTestId("oauth-app-uris").fill("http://app.customer.example.test/cb");
  await page.getByTestId("oauth-app-create").click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("must start with https://");
  await expect(page.getByTestId("oauth-app-name")).toBeVisible();

  await page.getByTestId("oauth-app-uris").fill(CALLBACK);
  await page.getByTestId("oauth-app-create").click();
  await expect(page.getByRole("dialog")).toBeHidden();
  const row = page.getByTestId("oauth-app-row").first();
  await expect(row).toContainText(`E2E ${founder.account.tag}`);
  await expect(row.getByTestId("oauth-app-unverified")).toBeVisible();
  await expect(row.getByTestId("oauth-app-client-id")).not.toHaveText("");
  await expect(row).not.toContainText("secret");

  await row.locator('[data-testid^="oauth-app-delete-"]').click();
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText("People who connected this app lose access now");
  await refreshStepUp(page, founder.secret);
  await confirm.getByTestId("confirm-run").click();
  await expect(page.getByTestId("oauth-app-row")).toHaveCount(0);
  await expect(page.getByText("No apps yet")).toBeVisible();
});

test("K-08 reads right to left in Arabic", async ({ page }) => {
  const founder = await loadFounder();
  await setPreferences(page, "ar", "light");
  await page.goto(`/w/${founder.workspace.id}/settings/oauth-apps`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByTestId("oauth-app-new")).toBeVisible();
});

test("K-08 says so in an alert when the list cannot be read", async ({ page }) => {
  const founder = await loadFounder();
  await setPreferences(page, "en", "light");
  await page.route("**/api/v1/workspaces/*/oauth-apps", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "server_error", message: "x", requestId: "r" } }),
    }),
  );
  await page.goto(`/w/${founder.workspace.id}/settings/oauth-apps`);
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page.getByTestId("oauth-app-row")).toHaveCount(0);
});
