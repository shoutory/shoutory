import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { APP_ORIGIN } from "../support/stack";

const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };

// Journey: an Owner deletes a workspace by typing its name, sees the grace banner on another screen, and restores it, all
// with the keyboard. The API, the database and the pages are the real ones; nothing is purged because the 30 days have
// not passed.
// The password check comes only when the last one is older than ten minutes: answer it if it appears, or move on when
// the call finished without it.
async function answerStepUp(page: Page, password: string, finished: () => Promise<boolean>): Promise<void> {
  const asked = page.getByTestId("stepup-password");
  await expect.poll(async () => (await asked.isVisible()) || (await finished())).toBe(true);
  if (await asked.isVisible()) {
    await asked.fill(password);
    await page.keyboard.press("Enter");
  }
}

test("T-09 delete a workspace by typing its name, see the grace on another screen, then restore it", async ({
  page,
}) => {
  // The founder's own workspace, not a new one: a person may make ten workspaces a day and the other specs use them.
  // It is restored in the end, and by the cleanup below when the walk stops half way, so no later spec meets it deleted.
  const { account, workspace: made } = await loadFounder();
  try {
    await walkDeleteAndRestore(page, account.password, made);
  } finally {
    await page.request.post(`/api/v1/workspaces/${made.id}/deletion/restore`, {
      headers: { ...WEB_CLIENT, "idempotency-key": `cleanup-${account.tag}` },
    });
  }
});

async function walkDeleteAndRestore(
  page: Page,
  password: string,
  made: { id: string; name: string },
): Promise<void> {
  await page.goto(`/w/${made.id}/settings/danger`);
  await page.getByTestId("deletion-open").focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("typed-confirm-input")).toBeFocused();

  // The button stays unavailable for a name that is not the workspace's, and pressing Enter then sends nothing.
  await page.keyboard.type(made.name.slice(0, -1));
  await expect(page.getByTestId("typed-confirm-submit")).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.type(made.name.slice(-1));
  await expect(page.getByTestId("typed-confirm-submit")).not.toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");

  const banner = page.getByTestId("deletion-banner");
  await answerStepUp(page, password, () => dialog.isHidden());
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("deletion-state")).toBeVisible();

  // The grace shows on every screen of the workspace, with the day and its time zone, and the workspace reads on.
  await page.goto(`/w/${made.id}/settings/general`);
  await expect(banner).toContainText("will be deleted for good after");
  await expect(banner).toContainText("UTC");

  await page.getByTestId("deletion-restore").focus();
  await page.keyboard.press("Enter");
  await answerStepUp(page, password, () => banner.isHidden());
  await expect(banner).toBeHidden();
  await page.goto(`/w/${made.id}/settings/danger`);
  await expect(page.getByTestId("deletion-open")).toBeVisible();
}

test("T-09 in Arabic reads right to left, and Escape closes the dialog and returns the focus", async ({
  page,
}) => {
  const { workspace } = await loadFounder();
  await page.addInitScript(() => localStorage.setItem("shoutory.locale", "ar"));
  await page.goto(`/w/${workspace.id}/settings/danger`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("حذف مساحة العمل");

  const open = page.getByTestId("deletion-open");
  await open.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toBeHidden();
  await expect(open).toBeFocused();
});
