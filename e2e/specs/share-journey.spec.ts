import { type Browser, expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";

// Journey: an admin makes a calendar link and a post link, a client opens each with no seat, and after the admin
// revokes it the client sees one dead page. The API, the worker and the pages are the real ones.
const DEAD = "This link no longer works here";

async function makeLink(page: Page, trigger: string): Promise<string> {
  await page.getByTestId(trigger).click();
  await page.getByTestId("client-link-create").click();
  await expect(page.getByTestId("client-link-once")).toBeVisible();
  const url = await page.getByTestId("client-link-address").inputValue();
  expect(new URL(url).hash).toMatch(/^#token=[A-Za-z0-9_-]{43}$/);
  await page.getByRole("button", { name: "Done" }).click();
  return url;
}

async function revokeFirst(page: Page, kind: "calendar" | "preview"): Promise<void> {
  await page
    .getByTestId("client-link-row")
    .and(page.locator(`[data-kind="${kind}"]`))
    .first()
    .getByRole("button", { name: "Revoke" })
    .click();
  await page.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
}

async function clientOpens(browser: Browser, url: string) {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto(url);
  await page.getByTestId("share-open").waitFor();
  expect(page.url()).not.toContain("token=");
  await page.getByTestId("share-open").click();
  return { context, page };
}

test("a calendar link is made, opened by a client and ended by a revoke", async ({ page, browser }) => {
  const { workspace } = await loadFounder();
  await page.goto(`/w/${workspace.id}/settings/share-links`);
  const url = await makeLink(page, "make-calendar-link");
  const { context, page: client } = await clientOpens(browser, url);
  await expect(client.getByTestId("share-toolbar")).toBeVisible();
  await revokeFirst(page, "calendar");
  await client.reload();
  await expect(client.getByText(DEAD)).toBeVisible();
  await context.close();
});

test("a post link is made, opens once for a client and is ended by a revoke", async ({ page, browser }) => {
  const { workspace } = await loadFounder();
  await page.goto(`/w/${workspace.id}/posts`);
  await page.getByTestId("post-row").first().getByRole("link").first().click();
  const url = await makeLink(page, "make-preview-link");
  const { context, page: client } = await clientOpens(browser, url);
  await expect(client.getByTestId("share-variant").first()).toBeVisible();
  const other = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const second = await other.newPage();
  await second.goto(url);
  await second.getByTestId("share-open").click();
  await expect(second.getByText("already opened on another device")).toBeVisible();
  await other.close();
  await page.goto(`/w/${workspace.id}/settings/share-links`);
  await revokeFirst(page, "preview");
  await client.reload();
  await expect(client.getByText(DEAD)).toBeVisible();
  await context.close();
});
