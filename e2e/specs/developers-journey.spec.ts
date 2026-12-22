import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { setPreferences } from "../support/screens";

// The developer start page, and the connected apps page: a snippet is copied, a permission is changed, a delete that
// is not in effect is marked and the connection is checked. The grant is a fixed answer, so no app has to consent.
const grant = (workspace: { id: string }) => ({
  id: "0190a000-0000-7000-8000-000000000b01",
  workspace_id: workspace.id,
  workspace_name: "Fixed workspace",
  user_id: "0190a000-0000-7000-8000-000000000b02",
  user_name: "Fixed person",
  scopes: ["posts:read", "posts:schedule", "posts:delete"],
  delete_not_live: true,
  granted_at: "2026-12-01T10:00:00.000Z",
  last_used_at: "2026-12-05T09:00:00.000Z",
});

async function fixedApps(page: Page, workspace: { id: string }, sent: unknown[]): Promise<void> {
  const app = {
    client_id: "fixed-app",
    name: "Terminal",
    publisher_host: null,
    verified: false,
    grants: [grant(workspace)],
  };
  await page.route("**/api/me/connected-apps**", (route) => {
    if (route.request().method() === "PATCH") {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ json: { data: { scopes: ["posts:read", "posts:delete"] } } });
    }
    const members = new URL(route.request().url()).searchParams.get("scope") === "workspace";
    return route.fulfill({ json: { data: members ? [] : [app], meta: { next_cursor: null } } });
  });
}

test("the start page shows this workspace's id and a placeholder key, in English and Arabic", async ({
  page,
}) => {
  const founder = await loadFounder();
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${founder.workspace.id}/settings/developers`);
  await expect(page.getByTestId("start-request")).toContainText(founder.workspace.id);
  await expect(page.getByTestId("start-request")).toContainText("shy_YOUR_KEY");
  await setPreferences(page, "ar", "light");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByTestId("start-request")).toHaveAttribute("dir", "ltr");
});

test("connected apps: copy a snippet, edit a permission, see a delete that is not live, check", async ({
  page,
  context,
}) => {
  const founder = await loadFounder();
  const sent: unknown[] = [];
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await setPreferences(page, "en", "light");
  await fixedApps(page, founder.workspace, sent);
  await page.goto("/account/connected-apps");
  await page.getByTestId("connect-code-copy").press("Enter");
  await expect(page.getByTestId("connect-code-state")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("/mcp");
  await expect(page.getByTestId("grant-delete-not-live")).toBeVisible();

  await page.getByTestId(`grant-edit-${grant(founder.workspace).id}`).press("Enter");
  await page.getByTestId("grant-scope-posts:schedule").click();
  await expect(page.getByRole("dialog")).toContainText("can no longer schedule or publish");
  await page.getByTestId("confirm-run").press("Enter");
  await expect(page.getByTestId("grant-saved")).toBeVisible();
  expect(sent).toHaveLength(1);

  await page.getByTestId("connect-check").press("Enter");
  await expect(page.getByTestId("connect-result")).toContainText("Terminal");
});

test("connected apps read right to left in Arabic, with the text for a client left to right", async ({
  page,
}) => {
  await setPreferences(page, "ar", "light");
  await page.goto("/account/connected-apps");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByTestId("connect-code")).toHaveAttribute("dir", "ltr");
});
