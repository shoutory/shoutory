import { expect, type Page, test } from "@playwright/test";
import { createClient, createMember, loadFounder } from "../support/journey";
import { nextTotp } from "../support/totp";

const MAX_TABS = 20;

async function tabTo(page: Page, id: string, direction: "Tab" | "Shift+Tab" = "Tab"): Promise<void> {
  for (let presses = 0; presses <= MAX_TABS; presses += 1) {
    const active = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);
    if (active === id) return;
    await page.keyboard.press(direction);
  }
  throw new Error(`${id} is not reachable by ${direction} within ${MAX_TABS} presses`);
}

test("keyboard only: sign-in, MFA, workspace switch", async ({ page, browser }) => {
  const founder = await loadFounder();
  // Neither name contains the other, so typing one name matches one workspace only.
  const second = await createClient(page, `Keyboard target ${founder.account.tag}`);
  const { account, secret } = await createMember({
    browser,
    inviter: page,
    label: "keyboard",
    workspaces: [founder.workspace, second],
  });
  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const seen = await guest.newPage();
  const keys = seen.keyboard;

  await seen.goto("/sign-in");
  await tabTo(seen, "sign-in-email");
  await keys.type(account.email);
  await keys.press("Tab");
  await tabTo(seen, "sign-in-password");
  await keys.type(account.password);
  await keys.press("Enter");

  await seen.waitForURL(/\/mfa/);
  await tabTo(seen, "mfa-code");
  await keys.type(await nextTotp(secret));
  await keys.press("Enter");
  // Two clients, so the sign-in lands on All clients, with the focus on the main area that follows the bar: a person
  // goes back to the switcher with Shift+Tab (forward Tab only wraps round on a page with few controls).
  await seen.waitForURL(/\/o\//);
  await expect(seen.locator("main#main")).toBeFocused();

  const target = second;
  await tabTo(seen, "switcher-workspace", "Shift+Tab");
  await keys.press("Enter");
  await expect(seen.getByTestId("palette-search")).toBeFocused();
  await keys.type(target.name);
  await keys.press("Enter");
  await expect(seen.getByTestId("workspace-name")).toHaveText(target.name);
  expect(seen.url()).toContain(`/w/${target.id}`);

  await seen.goto(`/w/${target.id}/media`);
  // The walk starts at the screen's own heading, so it never depends on how many links the navigation holds.
  await seen.getByTestId("media-heading").focus();
  await tabTo(seen, "media-search");
  // The input has no outline of its own: the box around it carries the ring while the input has the focus.
  const ring = await seen
    .getByTestId("media-search")
    .evaluate((input) => getComputedStyle(input.parentElement as HTMLElement).outlineStyle);
  expect(ring).not.toBe("none");
  await tabTo(seen, "media-tag-filter");
  await tabTo(seen, "media-type");
  await guest.close();
});
