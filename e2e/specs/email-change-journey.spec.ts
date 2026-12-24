import { expect, test } from "@playwright/test";
import {
  confirmEmail,
  inviteMember,
  loadFounder,
  memberHeaders,
  newAccount,
  signIn,
  signUp,
} from "../support/journey";
import { waitForLink } from "../support/mail";
import { setPreferences } from "../support/screens";

const PHONE = { width: 390, height: 844 };

for (const locale of ["en", "ar"] as const) {
  test(`a person changes the sign-in email and signs in with the new one (${locale})`, async ({
    page,
    browser,
  }) => {
    const founder = await loadFounder();
    const label = `mail-change-${locale}`;
    const account = newAccount(label);
    const next = newAccount(`${label}-new`).email;
    const context = await browser.newContext({
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: memberHeaders(label),
      viewport: PHONE,
    });
    const seen = await context.newPage();
    await setPreferences(seen, locale, "light");
    await inviteMember(page, founder.workspace.id, account.email);
    await signUp(seen, account);
    await confirmEmail(seen, await waitForLink({ to: account.email, path: "/auth/verify" }));
    await signIn(seen, account);

    await seen.goto("/account/security");
    await seen.getByTestId("change-email-new").fill(next);
    await seen.getByTestId("change-email-send").click();
    await expect(seen.getByTestId("change-email-sent")).not.toBeEmpty();

    await seen.goto(await waitForLink({ to: next, path: "/auth/email-change" }));
    await expect(seen).toHaveURL(/\/auth\/email-change$/);
    await seen.getByTestId("email-change-confirm").click();
    await expect(seen.getByRole("status").filter({ hasText: /\S/ })).toBeVisible();

    await context.clearCookies();
    await signIn(seen, { ...account, email: next });
    await context.close();
  });
}
