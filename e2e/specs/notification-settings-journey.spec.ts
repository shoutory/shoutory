import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";

// Journey: a person opens the notification settings, turns one route off and back on, sets the time of their digest, then
// adds a team chat target (the address is checked and sealed by the real API), sends a test message and removes the
// target. The browser is real and the page is the built one. Only the test message is answered here: the image has no
// network to a chat service, and the journey must show that "Sent" appears only after the chat answered.
const ADDRESS = "https://hooks.slack.com/services/T0000TEST/B0000TEST/e2e-journey-hook";
const NAME = "E2E team room";

// A save and a replacement ask for a recent step-up; when the dialog shows, the founder proves who they are again.
async function confirmIdentity(page: Page, password: string): Promise<void> {
  const field = page.getByTestId("stepup-password");
  if (await field.isVisible({ timeout: 5000 }).catch(() => false)) {
    await field.fill(password);
    await page.getByTestId("stepup-submit").click();
  }
}

// The input of a switch is visually hidden, so it is read for its state and its label is pressed.
const switchOf = (page: Page, group: string, column: number) =>
  page.getByTestId(`group-${group}`).getByRole("switch").nth(column);
const pressSwitch = (page: Page, group: string, column: number) =>
  page.getByTestId(`group-${group}`).locator("label").nth(column).click();

// Steps 1 to 3: a switch moves only after the server answered, and the digest keeps the time given.
async function setPreferences(page: Page): Promise<void> {
  const email = switchOf(page, "post_failed", 1);
  await expect(email).toBeChecked();
  await pressSwitch(page, "post_failed", 1);
  await expect(email).not.toBeChecked();
  // The way back is by keyboard alone: focus the switch and press Space.
  await email.focus();
  await page.keyboard.press("Space");
  await expect(email).toBeChecked();
  await page.getByTestId("digest-time").fill("07:30");
  await page.getByTestId("digest-save").click();
  await expect(page.getByTestId("digest-saved")).toHaveText(/\S/);
  await page.reload();
  await expect(page.getByTestId("digest-time")).toHaveValue("07:30");
}

// Step 4: an address of the kind is saved, and the list shows the target with no address in it.
async function addTarget(page: Page, password: string): Promise<void> {
  await page.getByTestId("target-add").click();
  await page.getByTestId("target-name").fill(NAME);
  await page.getByTestId("target-url").fill(ADDRESS);
  await page.getByTestId("target-group-post_failed").click();
  await page.getByTestId("target-save").click();
  await confirmIdentity(page, password);
  const row = page.getByTestId("target-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(NAME);
  await expect(row).not.toContainText("e2e-journey-hook");
}

// Step 5: the test button is busy until the chat answered, and "Sent" shows only then.
async function sendTest(page: Page): Promise<void> {
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route("**/notification-targets/*/test", async (route) => {
    await answered;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { ok: true } }),
    });
  });
  await page.getByTestId("target-test").click();
  await expect(page.getByTestId("target-test")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("target-test-ok")).toHaveCount(0);
  answer();
  await expect(page.getByTestId("target-test-ok")).toBeVisible();
}

// Step 6: removing says what stops; closing the dialog leaves the target, and the second time it goes.
async function removeTarget(page: Page): Promise<void> {
  const row = page.getByTestId("target-row");
  await page.getByTestId("target-remove").click();
  await expect(page.getByTestId("impact")).toContainText(NAME);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("impact")).toHaveCount(0);
  await expect(row).toHaveCount(1);
  await page.getByTestId("target-remove").click();
  await page.getByTestId("target-remove-confirm").click();
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId("targets-empty")).toBeVisible();
}

test("a member sets what reaches them and their digest, and an admin adds, tests and removes a chat target", async ({
  page,
}) => {
  const { workspace, account } = await loadFounder();
  await page.goto(`/w/${workspace.id}/settings/notifications`);
  await expect(page.getByTestId("notification-matrix")).toBeVisible();
  await setPreferences(page);
  await addTarget(page, account.password);
  await sendTest(page);
  await removeTarget(page);
});
