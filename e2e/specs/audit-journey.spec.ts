import { expect, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { APP_ORIGIN } from "../support/stack";

// Journey: the founder's workspace log lists a real audited action, narrows to it by action code, and exports it. The
// API, the worker that builds the file and the pages are the real ones.
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };

test("the Verify button stays where it is while the first rows of the log arrive", async ({ page }) => {
  const { workspace } = await loadFounder();
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/audit-logs\?limit=25$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`/w/${workspace.id}/settings/audit`);
  const verify = page.getByTestId("audit-verify-run");
  await expect(verify).toBeVisible();
  const before = await verify.boundingBox();
  await expect(page.getByTestId("audit-row")).toHaveCount(0);
  release();
  await expect(page.getByTestId("audit-row").first()).toBeVisible();
  expect(await verify.boundingBox()).toEqual(before);
});

test("the audit log filters by action and exports to a file that downloads as an attachment", async ({
  page,
  request,
}) => {
  const { workspace, account } = await loadFounder();
  const invited = await request.post(`/api/v1/workspaces/${workspace.id}/invitations`, {
    headers: WEB_CLIENT,
    data: { email: `audit-journey-${account.tag}@example.test`, role_key: "viewer" },
  });
  expect(invited.status()).toBe(201);

  await page.goto(`/w/${workspace.id}/settings/audit`);
  const rows = page.getByTestId("audit-row");
  await expect(rows.first()).toBeVisible();

  await page.getByTestId("audit-filter-action").click();
  await page.getByTestId("audit-filter-action-invitation.created").click();
  await expect(rows.first()).toBeVisible();
  const actions = await rows.locator("td:nth-child(3)").allTextContents();
  expect(actions.length).toBeGreaterThan(0);
  expect(new Set(actions.map((text) => text.trim()))).toEqual(new Set(["invitation.created"]));

  await page.getByTestId("audit-export-run").click();
  const link = page.getByTestId("audit-export-download");
  const password = page.getByTestId("stepup-password");
  await link.or(password).waitFor();
  if (await password.isVisible()) {
    await password.fill(account.password);
    await page.getByRole("button", { name: "Confirm" }).click();
  }
  await expect(link).toBeVisible({ timeout: 30_000 });

  const file = await request.get((await link.getAttribute("href")) ?? "");
  expect(file.status()).toBe(200);
  expect(file.headers()["content-disposition"]).toMatch(/^attachment/);
  expect(await file.text()).toContain("invitation.created");
});
