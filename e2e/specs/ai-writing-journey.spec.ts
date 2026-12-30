import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { axeViolations } from "../support/quality";
import {
  DRAFT_ID,
  DRAFT_VERSION,
  fulfilComposer,
  fulfilWriting,
  type Locale,
  SUGGESTION_TEXT,
  setPreferences,
  WRITING_NO_ANSWER,
} from "../support/screens";

// The founder asks the writing assistant for a rewrite, by keyboard, in both languages. The stack reaches no model, and
// the server would refuse an answer it never gave, so the composer and the writing routes are answered in the browser.

const DRAFT_TEXT = "Doors open on Saturday at nine.";

async function openDraft(page: Page, locale: Locale) {
  const founder = await loadFounder();
  const workspace = founder.workspace.id;
  await setPreferences(page, locale, "light");
  await fulfilComposer(page, workspace, true);
  await page.route(`**/api/v1/workspaces/${workspace}/posts/${DRAFT_ID}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ json: { data: { id: DRAFT_ID, version_id: DRAFT_VERSION } } })
      : route.fallback(),
  );
  await fulfilWriting(page, workspace);
  await page.goto(`/w/${workspace}/posts/${DRAFT_ID}/edit`);
  return workspace;
}

const byId = (page: Page, id: string) => page.getByTestId(id);
const opener = (page: Page) => byId(page, "ai-open").first();

for (const locale of ["en", "ar"] as const) {
  test(`a suggestion is asked for, edited, used and undone by keyboard (${locale})`, async ({ page }) => {
    await openDraft(page, locale);
    const text = byId(page, "composer-base");
    await opener(page).press("Enter");
    await expect(byId(page, "ai-cost")).toContainText("example-model");
    expect(await axeViolations(page)).toEqual([]);

    await byId(page, "ai-action-rewrite").press("Enter");
    const suggestion = byId(page, "ai-suggestion");
    await expect(suggestion).toHaveValue(SUGGESTION_TEXT);
    await expect(suggestion).toHaveAttribute("dir", "auto");
    await expect(text).toHaveValue(DRAFT_TEXT);
    expect(await axeViolations(page)).toEqual([]);

    await suggestion.press("Control+End");
    await suggestion.pressSequentially("!");
    await byId(page, "ai-use").press("Enter");
    await expect(text).toHaveValue(`${SUGGESTION_TEXT}!`);
    await expect(byId(page, "ai-mark")).toHaveAttribute("data-level", "some");
    await byId(page, "ai-undo").press("Enter");
    await expect(text).toHaveValue(DRAFT_TEXT);
    await expect(byId(page, "ai-mark")).toHaveCount(0);

    await byId(page, "ai-action-rewrite").press("Enter");
    await byId(page, "ai-discard").press("Enter");
    await expect(suggestion).toHaveCount(0);
    await expect(text).toHaveValue(DRAFT_TEXT);

    // Escape closes the panel and gives the focus back to the button that opened it.
    await byId(page, "ai-close").press("Escape");
    await expect(byId(page, "ai-panel")).toHaveCount(0);
    await expect(opener(page)).toBeFocused();

    // Fitted to the draft's one channel, the answer becomes that channel's own text, with its mark.
    await opener(page).press("Enter");
    await byId(page, "ai-action-adapt").press("Enter");
    await byId(page, "ai-use").press("Enter");
    await expect(text).toHaveValue(DRAFT_TEXT);
    await byId(page, "tab-channel").press("Enter");
    await expect(byId(page, "composer-variant-text")).toHaveValue(SUGGESTION_TEXT);
    await expect(byId(page, "ai-mark")).toHaveAttribute("data-level", "full");
    expect(await axeViolations(page)).toEqual([]);
    await byId(page, "ai-mark-remove").press("Enter");
    await expect(byId(page, "ai-mark")).toHaveCount(0);

    // The button that opened it went with its tab, so the focus goes to the page's content.
    await byId(page, "ai-close").press("Escape");
    await expect(byId(page, "ai-panel")).toHaveCount(0);
    await expect(page.locator("#main")).toBeFocused();
  });
}

test("a request that waits, one that fails and an answer over the limit are all said", async ({ page }) => {
  const workspace = await openDraft(page, "en");
  const run = `**/api/v1/workspaces/${workspace}/ai/writing/run`;
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(run, async (route) => {
    await held;
    await route.fulfill(WRITING_NO_ANSWER);
  });
  await opener(page).press("Enter");
  await byId(page, "ai-action-rewrite").press("Enter");
  await expect(byId(page, "ai-running")).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);
  release();
  await expect(byId(page, "ai-failure")).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);

  await page.route(run, (route) =>
    route.fulfill({
      json: {
        data: {
          id: "0190a000-0000-7000-8000-0000000003d2",
          text: "word ".repeat(80).trim(),
          state: "cut",
          new_links: [],
          banned_words: [],
        },
      },
    }),
  );
  // A request on the text itself that got no answer is asked again by its action.
  await byId(page, "ai-action-rewrite").press("Enter");
  await expect(byId(page, "ai-over")).toBeVisible();
  await expect(byId(page, "ai-cut")).toBeVisible();
  await byId(page, "ai-use").press("Enter");
  // The suggestion has a counter of its own, so the composer's is read once the panel's is gone.
  await expect(byId(page, "ai-suggestion")).toHaveCount(0);
  await expect(page.locator('[data-over="true"]').first()).toBeVisible();
});
