import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { setPreferences } from "../support/screens";
import { makeKey, uploadLink } from "../support/upload-link";

// The founder's key asks for upload links and the founder opens them: a file is sent once and said to be done, a used
// link says so, and a file that is too large or of another type is refused before the link is spent.
test.describe.configure({ mode: "serial" });

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const png = { name: "cover.png", mimeType: "image/png", buffer: PNG };
let key = "";
let name = "";

async function pick(page: Page, file: typeof png): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId("upload-pick").press("Enter");
  await (await chooser).setFiles(file);
}

test("a file is uploaded once, and the link then says it was used", async ({ page, request }) => {
  const founder = await loadFounder();
  name = `uploads ${founder.account.tag}`;
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${founder.workspace.id}/settings/api-keys`);
  key = await makeKey(page, founder.secret, name, "drafts:create");
  await page.goto(await uploadLink(request, key, founder.workspace.id, PNG.length));
  await expect(page).toHaveURL(/\/uploads\//);
  await expect(page.getByTestId("upload-name")).toContainText("cover.png");
  await pick(page, png);
  await expect(page.getByTestId("upload-done")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("upload-used")).toBeVisible();
});

test("a file of another size or type is refused and the link stays usable, in Arabic too", async ({
  page,
  request,
}) => {
  const founder = await loadFounder();
  await setPreferences(page, "ar", "light");
  const link = await uploadLink(request, key, founder.workspace.id, PNG.length);
  await page.goto(link);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await pick(page, { ...png, buffer: Buffer.concat([PNG, PNG]) });
  await expect(page.getByTestId("upload-too-large")).toBeVisible();
  await pick(page, { ...png, name: "cover.gif", mimeType: "image/gif" });
  await expect(page.getByTestId("upload-wrong-type")).toBeVisible();
  await pick(page, png);
  await expect(page.getByTestId("upload-done")).toBeVisible();
});

test("an expired link and an unknown one say so", async ({ page }) => {
  await setPreferences(page, "en", "light");
  await page.goto("/uploads/a_token_that_no_link_was_ever_made_with_0001");
  await expect(page.getByTestId("upload-unknown")).toBeVisible();
  // No link outlives a test run, so the server's answer for one that did is given here.
  await page.route("**/api/me/upload-link", (route) =>
    route.fulfill({
      json: {
        data: {
          state: "expired",
          file_name: "cover.png",
          content_type: "image/png",
          size_bytes: PNG.length,
          expires_at: "2026-01-01T00:00:00.000Z",
        },
      },
    }),
  );
  await page.reload();
  await expect(page.getByTestId("upload-expired")).toBeVisible();
});

test("the key made for the uploads is revoked", async ({ page }) => {
  const founder = await loadFounder();
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${founder.workspace.id}/settings/api-keys`);
  const row = page.getByTestId("key-row").filter({ hasText: name });
  await row.locator('[data-testid^="key-revoke-"]').click();
  await page.getByRole("dialog").getByTestId("confirm-run").click();
  await expect(row).toHaveAttribute("data-state", "revoked");
});
