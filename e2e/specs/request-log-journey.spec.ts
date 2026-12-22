import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { setPreferences } from "../support/screens";
import { callTool, makeKey } from "../support/upload-link";

// The founder makes two keys, one calls a tool and one is refused a route, and the request log shows both, by key and
// by the class of the status. The keys are revoked at the end.
test.describe.configure({ mode: "serial" });

async function choose(page: Page, filter: string, option: string): Promise<void> {
  await page.getByTestId(`request-filter-${filter}`).press("Enter");
  await page.getByRole("option", { name: option }).press("Enter");
}

test("the log lists calls to this workspace, by key and by result, with the tool named", async ({
  page,
  request,
}) => {
  const founder = await loadFounder();
  const workspace = founder.workspace.id;
  const [reader, refused] = [`log reader ${founder.account.tag}`, `log refused ${founder.account.tag}`];
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${workspace}/settings/api-keys`);
  const first = await makeKey(page, founder.secret, reader, "channels:read");
  const second = await makeKey(page, founder.secret, refused, "posts:read");
  const listed = await callTool(request, first, "list_channels", { workspace_id: workspace });
  expect(listed.status()).toBe(200);
  const denied = await request.get(`/api/v1/workspaces/${workspace}/channels`, {
    headers: { authorization: `Bearer ${second}` },
  });
  expect(denied.status()).toBe(403);

  await page.goto(`/w/${workspace}/settings/request-log`);
  await expect(page.getByTestId("request-intro")).toContainText("to this workspace");
  const rows = page.getByTestId("request-row");
  await expect(rows.filter({ hasText: reader }).getByTestId("request-tool")).toContainText("list_channels");

  await choose(page, "status", "Client errors (4xx)");
  await expect(rows.filter({ hasText: refused })).toHaveCount(1);
  await expect(rows.filter({ hasText: reader })).toHaveCount(0);

  await choose(page, "status", "Any result");
  await choose(page, "principal", reader);
  await expect(rows.filter({ hasText: reader })).not.toHaveCount(0);
  await expect(rows.filter({ hasText: refused })).toHaveCount(0);
});

test("the log reads right to left in Arabic and keeps the route left to right", async ({ page }) => {
  const founder = await loadFounder();
  await setPreferences(page, "ar", "light");
  await page.goto(`/w/${founder.workspace.id}/settings/request-log`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByTestId("request-intro")).toContainText("مساحة العمل هذه");
  await expect(page.getByTestId("request-route").first()).toHaveAttribute("dir", "ltr");
});

test("the keys made for the log are revoked", async ({ page }) => {
  const founder = await loadFounder();
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${founder.workspace.id}/settings/api-keys`);
  for (const name of ["log reader", "log refused"]) {
    const row = page.getByTestId("key-row").filter({ hasText: `${name} ${founder.account.tag}` });
    await row.locator('[data-testid^="key-revoke-"]').click();
    await page.getByRole("dialog").getByTestId("confirm-run").click();
    await expect(row).toHaveAttribute("data-state", "revoked");
  }
});
