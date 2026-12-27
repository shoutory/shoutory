import { expect, type Page } from "@playwright/test";
import { waitForFreshCode } from "./restore";
import { nextTotp } from "./totp";

// The founder has two-factor on, so a step-up asks for a code. The server asks only once ten minutes have passed since
// the last proof, which the specs that ran before can make happen, and it accepts a code once.
export async function answerStepUp(page: Page, secret: string): Promise<void> {
  await waitForFreshCode();
  await page.getByTestId("stepup-code").fill(await nextTotp(secret));
  await page.getByTestId("stepup-submit").click();
}

/** Answers the dialog when it shows; goes on when the action ended without asking. */
export async function answerStepUpIfAsked(
  page: Page,
  secret: string,
  finished: () => Promise<boolean>,
): Promise<void> {
  const field = page.getByTestId("stepup-code");
  await expect.poll(async () => (await field.isVisible()) || (await finished())).toBe(true);
  if (await field.isVisible()) await answerStepUp(page, secret);
}
