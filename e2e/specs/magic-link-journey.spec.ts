import { type Browser, expect, type Page, test } from "@playwright/test";
import {
  type Account,
  confirmEmail,
  createMember,
  inviteMember,
  loadFounder,
  memberHeaders,
  newAccount,
  signUp,
} from "../support/journey";
import { waitForLink } from "../support/mail";
import { nextTotp } from "../support/totp";

// The server counts link requests per client address, so each person signs in from an address of its own.
async function guestPage(browser: Browser, label: string): Promise<Page> {
  const guest = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: memberHeaders(label),
  });
  return guest.newPage();
}

// Asks on the sign-in page, opens the mailed page in the same browser and presses its button.
async function openMailedPage(seen: Page, account: Account): Promise<void> {
  await seen.goto("/sign-in");
  await seen.getByTestId("sign-in-by-link").click();
  await seen.getByTestId("link-email").fill(account.email);
  await seen.getByTestId("link-send").click();
  await expect(seen.getByTestId("link-sent")).not.toBeEmpty();

  const link = await waitForLink({ to: account.email, path: "/auth/link" });
  expect(new URL(link).search).toBe("");
  await seen.goto(link);
  await expect(seen).toHaveURL(/\/auth\/link$/);
  await seen.getByTestId("link-confirm").click();
}

test("sign in from a mailed link: the button signs a person without a second factor straight in", async ({
  page,
  browser,
}) => {
  const founder = await loadFounder();
  const account = newAccount("mail-plain");
  const seen = await guestPage(browser, "mail-plain");
  await inviteMember(page, founder.workspace.id, account.email);
  await signUp(seen, account);
  await confirmEmail(seen, await waitForLink({ to: account.email, path: "/auth/verify" }));

  await openMailedPage(seen, account);
  await expect(seen.getByTestId("onboarding-create")).toBeVisible();
  await seen.context().close();
});

// One member with a second factor: the link brings the person to the code step, and only the code signs in.
test("sign in from a mailed link: a member with a second factor gives the code after the button", async ({
  page,
  browser,
}) => {
  const founder = await loadFounder();
  const { account, secret } = await createMember({
    browser,
    inviter: page,
    label: "mail-link",
    workspaces: [founder.workspace],
    accept: false,
  });
  const seen = await guestPage(browser, "mail-link");
  await openMailedPage(seen, account);

  await seen.waitForURL(/\/mfa/);
  await seen.getByTestId("mfa-code").fill(await nextTotp(secret));
  await seen.getByTestId("mfa-submit").click();
  await expect(seen.getByTestId("onboarding-create")).toBeVisible();
  await seen.context().close();
});
