import { expect, type Page, test } from "@playwright/test";
import {
  type Account,
  createMember,
  loadFounder,
  memberHeaders,
  signIn,
  workspaceIdOf,
} from "../support/journey";
import { errorLeaks, TICK_WAIT_MS, targetWords, watchErrors } from "../support/publishing";
import { nextTotp } from "../support/totp";

// Journey: a member recycles a post that went out. The member is new and has an organization of their own, because the
// first confirmed post of an organization is read back once and the founder's belongs to the publish journey. The post is
// published through the stack, a queue with a slot every day is made, and the member makes a pool for it with a gap of one
// day and adds the post. The steps after the post is published are: press Add a pool, choose the queue and press Save,
// press Add a post, choose the post and press Add to pool. The screen then lists the post and previews its next use, which
// is not scheduled until the worker fills the slot.
const STAMP = Date.now();
const TEXT = `Evergreen guide ${STAMP}`;
const QUEUE = `Evergreen queue ${STAMP}`;

// The new member signs in with a code, makes an organization and a workspace, and connects the one channel.
async function startOrganization(page: Page, account: Account, secret: string): Promise<void> {
  await signIn(page, account);
  await page.waitForURL(/\/mfa/);
  await page.getByTestId("mfa-code").fill(await nextTotp(secret));
  await page.getByTestId("mfa-submit").click();
  await page.getByTestId("onboarding-organization").fill(`Evergreen organization ${account.tag}`);
  await page.getByTestId("onboarding-workspace").fill(`Evergreen workspace ${account.tag}`);
  await page.getByTestId("onboarding-type-personal").click();
  await page.getByTestId("onboarding-create").click();
  await page.getByTestId("onboarding-connect-start").click();
  await page
    .locator('[data-testid="provider-tile"][data-provider-id="bluesky"] [data-testid="tile-start"]')
    .click();
  await page.getByTestId("hint-field").fill("alice.example");
  await page.getByTestId("hint-continue").click();
  await page.waitForURL(/\/connect\/result\?/);
}

async function publishFirstPost(page: Page): Promise<void> {
  await page.getByTestId("first-post-step").getByRole("link").first().click();
  await page.getByTestId("composer-base").fill(TEXT);
  await page.getByTestId("publish-now").click();
  await page.getByTestId("publish-open").click();
  await page.waitForURL(/\/posts\/[0-9a-f-]{36}$/);
  await expect
    .poll(
      async () => {
        await page.reload();
        await page.getByTestId("post-target").first().waitFor();
        return (await targetWords(page)).includes("published");
      },
      { timeout: TICK_WAIT_MS, intervals: [3000] },
    )
    .toBe(true);
}

// A slot every day, so one is always inside the week the pool plans, however late in a day this runs.
async function makeQueue(page: Page, workspace: string): Promise<void> {
  await page.goto(`/w/${workspace}/queues`);
  await page.getByTestId("queue-new").click();
  await page.getByTestId("queue-name").fill(QUEUE);
  // A person presses the channel's own label: the workspace holds one channel, the one just connected.
  const box = page.getByTestId("queue-channel");
  await expect(box).toHaveCount(1);
  await box.click();
  await expect(box.locator("input")).toBeChecked();
  for (let day = 0; day < 7; day += 1) {
    await page.getByTestId("queue-add-slot").click();
    if (day > 0) {
      await page.getByTestId("queue-slot-row").nth(day).getByRole("button").first().click();
      await page.getByRole("option").nth(day).click();
    }
  }
  await page.getByTestId("queue-save").click();
  await expect(page.getByTestId("queue-editor")).toBeHidden();
}

// One day between uses, so a slot a day or more ahead is eligible whatever the post's age.
async function makePool(page: Page, workspace: string) {
  await page.goto(`/w/${workspace}/evergreen`);
  await expect(page.getByTestId("evergreen-heading")).toBeVisible();
  await page.getByTestId("evergreen-add").click();
  await page.getByTestId("evergreen-queue").click();
  await page.getByRole("option", { name: QUEUE }).click();
  await page.getByTestId("evergreen-gap").fill("1");
  await page.getByTestId("evergreen-pool-submit").click();
  const pool = page.getByTestId("evergreen-pool").filter({ hasText: QUEUE });
  await expect(pool).toBeVisible();
  return pool;
}

test("recycle a published post: a pool for a queue, the post added, and its next use previewed", async ({
  browser,
  page,
}) => {
  const { workspace } = await loadFounder();
  const label = "evergreen";
  const { account, secret } = await createMember({
    browser,
    inviter: page,
    label,
    workspaces: [workspace],
    accept: false,
  });
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: memberHeaders(label),
  });
  const errors: string[] = [];
  try {
    const mine = await context.newPage();
    watchErrors(mine, errors);
    await startOrganization(mine, account, secret);
    await publishFirstPost(mine);
    const own = workspaceIdOf(mine.url());
    await makeQueue(mine, own);
    const pool = await makePool(mine, own);

    await pool.getByTestId("evergreen-add-post").click();
    await mine.getByTestId("evergreen-post-choice").filter({ hasText: TEXT }).click();
    await mine.getByTestId("evergreen-post-submit").click();
    await expect(mine.getByTestId("evergreen-item").filter({ hasText: TEXT })).toBeVisible();
    // How many uses fall in the week depends on the hour the run starts, so only that there is one, and that each is this post.
    const picks = pool.getByTestId("evergreen-pick");
    await expect(picks.first()).toBeVisible();
    for (const pick of await picks.all()) await expect(pick).toContainText(TEXT);
    await expect(pool.getByTestId("evergreen-preview")).not.toContainText(/scheduled/i);
  } finally {
    await context.close();
  }
  expect(await errorLeaks(errors), "no error body holds a secret").toEqual([]);
});
