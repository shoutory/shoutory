import { expect, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { DRAFT_ID, DRAFT_VERSION, fulfilComposer } from "../support/screens";

// Journey: a member adds a saved UTM preset to the links of a post, then schedules it while the workspace shortener is
// failing. The post is still scheduled and the page says its links stayed long. The browser is real and the page is the
// built one; the API answers are made here, because the image has no connected channel and the journey makes no sign-up.
const json = (body: unknown, status = 200) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});
const WHEN = "2099-01-05T09:00";
const PRESET = {
  id: "0190a000-0000-7000-8000-00000000e001",
  name: "Newsletter",
  source: "newsletter",
  medium: "email",
  campaign: "launch",
  content: null,
  term: null,
};

test("a UTM preset is added to a link, and a failing shortener never stops the schedule", async ({
  page,
}) => {
  const { workspace } = await loadFounder();
  const base = `**/api/v1/workspaces/${workspace.id}`;
  await fulfilComposer(page, workspace.id, true);
  const saved: unknown[] = [];
  await page.route(`${base}/utm-presets`, (route) => route.fulfill(json({ data: { items: [PRESET] } })));
  await page.route(`${base}/posts/${DRAFT_ID}`, (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    saved.push(route.request().postDataJSON());
    return route.fulfill(json({ data: { id: DRAFT_ID, version_id: DRAFT_VERSION, pending_changes: [] } }));
  });
  await page.route(`${base}/posts/${DRAFT_ID}/schedule`, (route) =>
    route.fulfill(
      json({
        data: {
          post_id: DRAFT_ID,
          variant_ids: ["0190a000-0000-7000-8000-0000000003c1"],
          local_due: WHEN,
          due_tz: "UTC",
          due_at: `${WHEN}:00.000Z`,
          warnings: [
            { reason: "shortener_failed", variant: "0190a000-0000-7000-8000-0000000003c1", count: 1 },
          ],
        },
      }),
    ),
  );

  await page.goto(`/w/${workspace.id}/posts/${DRAFT_ID}/edit`);
  const text = page.getByTestId("composer-base");
  await text.fill("Read https://example.com/launch");
  await page.getByTestId("helpers-open").click();
  await page.getByTestId("helpers-tab-utm").click();
  await page.getByTestId("utm-use").click();
  await expect(text).toHaveValue(
    "Read https://example.com/launch?utm_source=newsletter&utm_medium=email&utm_campaign=launch",
  );

  await page.getByTestId("schedule-when").fill(WHEN);
  await page.getByTestId("schedule-submit").click();
  await expect(page.getByTestId("schedule-done")).toBeVisible();
  await expect(page.getByTestId("link-warning")).toBeVisible();
});
