import { expect, type Page, test } from "@playwright/test";
import { scanStack } from "../support/canary";
import { armUnclearCommit, holdBlueskyReads, release, seen } from "../support/control";
import { createMember, loadFounder, memberHeaders, signIn } from "../support/journey";
import {
  ALL_PROVIDERS,
  CONNECTORS,
  errorLeaks,
  type Provider,
  publishNow,
  runSecrets,
  TICK_WAIT_MS,
  tabTo,
  targetWords,
  watchCallbacks,
  watchErrors,
} from "../support/publishing";
import { inPage } from "../support/quality";
import { stackRun } from "../support/stack";
import { nextTotp } from "../support/totp";

// The channels the first test connects, and the provider callbacks it saw, for the tests after it.
const channels = {} as Record<Provider, string>;
const callbacks: Record<string, string> = {};
const errors: string[] = [];
// After the person resolves an unclear outcome, the page shows the new state within a minute.
const RESOLVE_WAIT_MS = 60_000;

test.describe.configure({ mode: "serial" });

const field = (page: Page, id: string) => page.getByTestId(id);
const evidence = (page: Page) => field(page, "target-evidence").allTextContents();

async function untilTargets(page: Page, done: (words: string[]) => boolean, timeout = TICK_WAIT_MS) {
  // The post page loads its code on first open, so the address changes a moment after the click.
  await page.waitForURL(/\/posts\/[0-9a-f-]{36}$/);
  await expect
    .poll(
      async () => {
        await page.reload();
        await field(page, "post-target").first().waitFor();
        return done(await targetWords(page));
      },
      { timeout, intervals: [3000] },
    )
    .toBe(true);
}

// The confirmation read-back runs after a target shows "published", so evidence is read once none is waiting.
async function untilReadBack(page: Page) {
  await expect
    .poll(
      async () => {
        await page.reload();
        await field(page, "target-evidence").first().waitFor();
        return (await evidence(page)).some((line) => line === "Sent, waiting to confirm");
      },
      { timeout: TICK_WAIT_MS, intervals: [3000] },
    )
    .toBe(false);
}

test("publish now to four providers, Bluesky connected through the wizard like the others", async ({
  page,
}) => {
  const { workspace } = await loadFounder();
  watchCallbacks(page, callbacks);
  watchErrors(page, errors);
  for (const provider of ALL_PROVIDERS) channels[provider] = await CONNECTORS[provider](page, workspace.id);
  expect(new Set(Object.values(channels)).size).toBe(4);

  await publishNow(page, workspace.id, "One post, four networks");
  await untilTargets(page, (words) => words.filter((word) => word === "published").length === 4);
  await expect(field(page, "post-summary")).toContainText("4 of 4 published");

  await untilReadBack(page);
  const lines = await evidence(page);
  expect(lines.filter((line) => line === "Sent")).toHaveLength(2);
  for (const line of lines.filter((one) => one !== "Sent")) {
    expect(line).toMatch(/^(Confirmed|Sent, .+ accepted it)$/);
  }
  await expect(field(page, "first-post-confirmed")).toBeVisible({ timeout: TICK_WAIT_MS });

  const stored = await seen();
  for (const provider of ALL_PROVIDERS) {
    expect(stored[provider].stored.map((post) => post.text)).toContain("One post, four networks");
  }
});

test("an unclear outcome is resolved by the user, and nothing is sent twice", async ({ page }) => {
  const { workspace, secret } = await loadFounder();
  watchErrors(page, errors);
  const text = "An answer that never arrived";
  await armUnclearCommit("telegram");
  await publishNow(page, workspace.id, text, [channels.telegram]);
  await untilTargets(page, (words) => words.includes("needs_human"));

  await field(page, "action-resolve").click();
  await field(page, "resolve-choice-attest_published").click();
  // Saying it was posted asks for no sentence: only the choices that could create a duplicate do.
  await expect(field(page, "resolve-ack-sentence")).toHaveCount(0);
  // The founder has two-factor on, so a step-up asks for a code; it is asked once ten minutes have passed since the
  // last proof, which the specs that run before this one can make happen. The answer to the resolve says whether it was
  // asked (`isVisible` takes no timeout, so it would read the page before the answer drew the prompt).
  const answered = page.waitForResponse(
    (response) => response.request().method() === "POST" && response.url().includes("/resolutions/"),
  );
  await field(page, "resolve-submit").click();
  if ((await answered).status() === 403) {
    // The page checks the code and then sends the resolve again by itself; a reload before that ends the check.
    const sentAgain = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && response.url().includes("/resolutions/") && response.ok(),
    );
    await field(page, "stepup-code").fill(await nextTotp(secret));
    await field(page, "stepup-submit").click();
    await sentAgain;
  }
  await untilTargets(page, (words) => words.includes("published"), RESOLVE_WAIT_MS);
  await expect(field(page, "target-evidence")).toHaveText("Confirmed by you");
  // Only this test's own text: other tests send to the same simulator.
  expect((await seen()).telegram.stored.filter((post) => post.text === text)).toHaveLength(1);
});

test("the first confirmed post of a new organization: no payment screen, receipt only while the read is held", async ({
  browser,
  page,
}) => {
  const { workspace } = await loadFounder();
  const label = "first-confirm";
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
  const urls: string[] = [];
  try {
    const mine = await context.newPage();
    watchErrors(mine, errors);
    mine.on("framenavigated", (frame) => urls.push(frame.url()));
    await signIn(mine, account);
    await mine.waitForURL(/\/mfa/);
    await field(mine, "mfa-code").fill(await nextTotp(secret));
    await field(mine, "mfa-submit").click();
    await field(mine, "onboarding-organization").fill(`Fresh organization ${account.tag}`);
    await field(mine, "onboarding-workspace").fill(`Fresh workspace ${account.tag}`);
    await field(mine, "onboarding-type-personal").click();
    await field(mine, "onboarding-create").click();

    await field(mine, "onboarding-connect-start").click();
    await mine
      .locator('[data-testid="provider-tile"][data-provider-id="bluesky"] [data-testid="tile-start"]')
      .click();
    await field(mine, "hint-field").fill("alice.example");
    await field(mine, "hint-continue").click();
    await mine.waitForURL(/\/connect\/result\?/);
    await field(mine, "first-post-step").getByRole("link").first().click();

    await holdBlueskyReads();
    try {
      await field(mine, "composer-base").fill("The first post of a new organization");
      await field(mine, "publish-now").click();
      await field(mine, "publish-open").click();
      await untilTargets(mine, (words) => words.includes("published"));
      await expect(field(mine, "target-evidence")).toHaveText(/^Sent, (.+ accepted it|waiting to confirm)$/);
      await expect(field(mine, "first-post-confirmed")).toHaveCount(0);
    } finally {
      await release();
    }
    await expect(field(mine, "first-post-confirmed")).toBeVisible({ timeout: TICK_WAIT_MS });
    await expect(field(mine, "target-evidence")).toHaveText("Confirmed");
    expect(urls.filter((url) => /billing|upgrade|checkout|plans?\b/i.test(new URL(url).pathname))).toEqual(
      [],
    );
    await expect(mine.locator('a[href*="/billing"]')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("the publish journey and the keyboard-only path run once in Arabic", async ({ browser }) => {
  const { workspace } = await loadFounder();
  await inPage(browser, { audience: "founder", locale: "ar", theme: "light" }, async (page) => {
    watchErrors(page, errors);
    await publishNow(page, workspace.id, "منشور واحد", [channels.mastodon]);
    await untilTargets(page, (words) => words.includes("published"));
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

    await page.goto(`/w/${workspace.id}/posts/new`);
    await tabTo(page, "picker-all");
    await page.keyboard.press("Space");
    await tabTo(page, "composer-base");
    await page.keyboard.type("منشور بلوحة المفاتيح");
    await expect(field(page, "publish-now")).not.toHaveAttribute("aria-disabled", "true");
    await tabTo(page, "publish-now");
    await page.keyboard.press("Enter");
    await expect(field(page, "publish-sent")).toBeVisible();
  });
});

test("no secret of the run is in a database column or a log, in any of its encodings", async () => {
  const secrets = await runSecrets();
  expect(
    Object.keys(secrets).filter((name) => name.startsWith("mastodon")),
    "a Mastodon token was issued",
  ).not.toEqual([]);
  const found = scanStack({ ...secrets, ...callbacks }, stackRun);
  expect(found).toEqual({ database: [], logs: [] });
  expect(await errorLeaks(errors, callbacks), "no error body holds a secret").toEqual([]);
  expect(Object.keys(callbacks).length, "the callbacks were seen").toBeGreaterThanOrEqual(4);
});
