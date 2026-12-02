import { expect, type Page, type Route, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { CONNECTED_CHANNEL, DRAFT_ID, DRAFT_VERSION, fulfilComposer } from "../support/screens";

// Journey: a member keeps text for later and writes it into a post, then keeps an idea and makes a draft from it. The
// browser is real and the page is the built one; the API answers are made here, because the image has no connected
// channel and the journey makes no sign-up and publishes nothing. The steps are: write a post with a variable nobody has
// saved (the checks name it and Schedule is unavailable), save the variable under Saved text and see the check clear, save a
// snippet and insert it, and schedule: the version that is saved before sending has the value written in. Then, on the
// Ideas screen: add an idea, make a draft from it for the channel, and land in the composer.
const json = (body: unknown, status = 200) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});
const SNIPPETS = /\/api\/v1\/workspaces\/[^/]+\/snippets(\?.*)?$/;
const IDEAS = /\/api\/v1\/workspaces\/[^/]+\/ideas(\?.*)?$/;
const WHEN = "2099-01-05T09:00";

interface Row {
  id: string;
  [key: string]: unknown;
}

// A list of the saved rows and the writes that add to it, as the server answers them.
async function keep(page: Page, address: RegExp, shape: (body: Record<string, unknown>, id: string) => Row) {
  const rows: Row[] = [];
  const bodies: Record<string, unknown>[] = [];
  await page.route(address, (route: Route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      bodies.push(body);
      const row = shape(body, `0190a000-0000-7000-8000-00000000f${String(rows.length + 1).padStart(3, "0")}`);
      rows.unshift(row);
      return route.fulfill(json({ data: { id: row.id } }, 201));
    }
    return route.fulfill(json({ data: rows, meta: { next_cursor: null } }));
  });
  return { rows, bodies };
}

// The post's saves, and the schedule it ends with.
async function answerPost(page: Page, base: string) {
  const saved: unknown[] = [];
  const sent: { schedule: Record<string, unknown> | null } = { schedule: null };
  await page.route(`${base}/posts/${DRAFT_ID}`, (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    saved.push(route.request().postDataJSON());
    return route.fulfill(json({ data: { id: DRAFT_ID, version_id: DRAFT_VERSION, pending_changes: [] } }));
  });
  await page.route(`${base}/posts/${DRAFT_ID}/schedule`, (route) => {
    sent.schedule = route.request().postDataJSON() as Record<string, unknown>;
    return route.fulfill(
      json({
        data: {
          post_id: DRAFT_ID,
          variant_ids: ["0190a000-0000-7000-8000-0000000003c1"],
          local_due: WHEN,
          due_tz: "UTC",
          due_at: `${WHEN}:00.000Z`,
        },
      }),
    );
  });
  return { saved, sent };
}

async function addInDrawer(page: Page, tab: string, name: string, text: string): Promise<void> {
  await page.getByTestId("helpers-open").click();
  await page.getByTestId(`helpers-tab-${tab}`).click();
  await page.getByTestId("helper-add").click();
  await page.getByTestId("helper-name").fill(name);
  await page.getByTestId("helper-text").fill(text);
  await page.getByTestId("helper-save").click();
}

async function ideaToDraft(page: Page, base: string, workspace: string): Promise<void> {
  const ideas = await keep(page, IDEAS, (body, id) => ({
    id,
    title: body.title,
    body_preview: body.body,
    status: "open",
    version: 1,
  }));
  const converted: { body: unknown } = { body: null };
  await page.route(`${base}/ideas/*/convert`, (route) => {
    converted.body = route.request().postDataJSON();
    return route.fulfill(json({ data: { id: DRAFT_ID, version_id: DRAFT_VERSION, dropped: [] } }, 201));
  });
  await page.goto(`/w/${workspace}/ideas`);
  await page.getByTestId("ideas-add").click();
  await page.getByTestId("ideas-title").fill("Behind the scenes");
  await page.getByTestId("ideas-body").fill("Show the workshop");
  await page.getByTestId("ideas-save").click();
  await expect(page.getByTestId("idea")).toHaveCount(1);
  expect(ideas.bodies).toEqual([{ title: "Behind the scenes", body: "Show the workshop" }]);
  await page.getByTestId("idea-convert").click();
  await page.locator(`[data-testid="ideas-channel"]:has(input[value="${CONNECTED_CHANNEL}"])`).click();
  await page.getByTestId("ideas-convert-confirm").click();
  await expect(page).toHaveURL(new RegExp(`/posts/${DRAFT_ID}/edit$`));
  await expect(page.getByTestId("composer-base")).toBeVisible();
  expect(converted.body).toEqual({ channel_ids: [CONNECTED_CHANNEL] });
}

test("saved text is written into a post, and an idea becomes a draft", async ({ page }) => {
  const { workspace } = await loadFounder();
  const base = `**/api/v1/workspaces/${workspace.id}`;
  await fulfilComposer(page, workspace.id, true);
  const post = await answerPost(page, base);
  const snippets = await keep(page, SNIPPETS, (body, id) => ({
    id,
    kind: body.kind,
    name: body.name,
    body_preview: body.body,
    version: 1,
  }));
  await page.route(/\/snippets\/[0-9a-f-]{36}$/, (route) =>
    route.fulfill(json({ data: { id: "x", body: String(snippets.bodies.at(-1)?.body ?? "") } })),
  );

  await page.goto(`/w/${workspace.id}/posts/${DRAFT_ID}/edit`);
  const text = page.getByTestId("composer-base");
  await text.fill("Visit {{shop}} today");
  await expect(page.getByTestId("check-issue")).toContainText("shop");
  await page.getByTestId("schedule-when").fill(WHEN);
  await expect(page.getByTestId("schedule-submit")).toHaveAttribute("aria-disabled", "true");

  // The variable is saved from the drawer, and the check clears without the text changing.
  await addInDrawer(page, "variable", "shop", "Joe's Shop");
  await expect(page.getByTestId("helper-row")).toHaveCount(1);
  await page.getByTestId("helpers-close").click();
  await expect(page.getByTestId("check-issue")).toHaveCount(0);
  await expect(text).toHaveValue("Visit {{shop}} today");

  // A snippet is saved and inserted where the caret was.
  await addInDrawer(page, "snippet", "Sign-off", "Thanks for reading");
  await page.getByTestId("helper-insert").click();
  await expect(page.getByTestId("helpers-drawer")).toBeHidden();
  await expect(text).toHaveValue(/Thanks for reading/);

  await expect(page.getByTestId("schedule-submit")).not.toHaveAttribute("aria-disabled", "true");
  await page.getByTestId("schedule-submit").click();
  await expect(page.getByTestId("schedule-done")).toBeVisible();
  expect(post.sent.schedule).not.toBeNull();
  const lastSaved = JSON.stringify(post.saved.at(-1));
  expect(lastSaved).toContain("Joe's Shop");
  expect(lastSaved).not.toContain("{{shop}}");

  await ideaToDraft(page, base, workspace.id);
});
