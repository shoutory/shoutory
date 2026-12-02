import { expect, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { DRAFT_ID, DRAFT_VERSION, fulfilComposer } from "../support/screens";

// Journey: a member writes one post in two languages of the same channel and then finds a post by an Arabic word spelled
// another way. The page is the built one and the API answers are made here, because the image has no connected channel.
// The steps are: add a language to the draft (one click), write its text, see the draft saved with both variants and
// their languages, then search the posts list and see the words reach the server as typed.
const json = (body: unknown, status = 200) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

test("a draft gets a second language, and the posts list is searched", async ({ page }) => {
  const { workspace } = await loadFounder();
  const base = `**/api/v1/workspaces/${workspace.id}`;
  await fulfilComposer(page, workspace.id, true);
  const saved: { draft: { variants: { locale: string | null; text: string }[] } }[] = [];
  await page.route(`${base}/posts/${DRAFT_ID}`, (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    saved.push(route.request().postDataJSON());
    return route.fulfill(json({ data: { id: DRAFT_ID, version_id: DRAFT_VERSION, pending_changes: [] } }));
  });

  await page.goto(`/w/${workspace.id}/posts/${DRAFT_ID}/edit`);
  await expect(page.getByTestId("tab-channel")).toHaveCount(1);
  await page.getByTestId("tab-channel").first().click();
  await page.getByTestId("add-language").click();
  await expect(page.getByTestId("tab-channel")).toHaveCount(2);
  await expect(page.getByTestId("variant-locale")).toHaveValue("en");
  await page.getByTestId("composer-variant-text").fill("Doors open on Saturday at nine.");
  await expect.poll(() => saved.length).toBeGreaterThan(0);
  expect(saved.at(-1)?.draft.variants.map((variant) => variant.locale)).toEqual([null, "en"]);

  const asked: (string | null)[] = [];
  await page.route(/\/api\/v1\/workspaces\/[^/]+\/posts(\?.*)?$/, (route) => {
    asked.push(new URL(route.request().url()).searchParams.get("q"));
    return route.fulfill(json({ data: [], meta: { next_cursor: null } }));
  });
  await page.goto(`/w/${workspace.id}/posts`);
  await page.getByTestId("posts-search").fill("أحمد");
  await page.getByTestId("posts-search-submit").click();
  await expect(page.getByTestId("posts-search-empty")).toBeVisible();
  expect(asked.at(-1)).toBe("أحمد");
});
