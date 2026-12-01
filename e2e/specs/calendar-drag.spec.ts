import { expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { CONNECTORS, localWhen, pickerRow } from "../support/publishing";
import { inPage, openScreen } from "../support/quality";
import { SCREENS } from "../support/screens";

// An item of the grid, not the scrolling region or the page body, which also hold a card and take the keyboard.
const EVENT = "[data-testid='calendar-grid'] [tabindex]:has([data-testid='calendar-card'])";
const DAY = 24 * 60 * 60;

const dayCell = (page: Page, day: string) => page.locator(`[data-date='${day}']`).first();

// The calendar read was served before the admission tick took the post, so the card on screen is stale: the server has
// the target in flight and refuses the move.
test("a drop on a stale card is refused: the card rolls back and the reason is shown", async ({
  browser,
}) => {
  const screen = SCREENS.find((candidate) => candidate.id === "calendar");
  if (screen === undefined) throw new Error("the catalogue has no calendar screen");
  await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
    await openScreen(page, screen, browser);
    await page.getByTestId("calendar-view-month").click();
    await page.route("**/posts/*/reschedule", (route) =>
      route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "conflict",
            message: "refused",
            requestId: "e2e-stale-card",
            details: { reason: "post_in_flight" },
          },
        }),
      }),
    );
    // The card is found by its text. A month cell holds its own events, so the day the card sits in is the `data-date` of
    // the nearest cell around it; a box is no help, since the drag scrolls the page and a box is relative to the window.
    const card = page.locator(EVENT).filter({ hasText: "Launch day teaser" });
    const dayOfCard = () => card.locator("xpath=ancestor::*[@data-date][1]").getAttribute("data-date");
    await expect(card).toBeVisible();
    const before = await dayOfCard();
    expect(before).toBe("2026-12-02");
    await card.dragTo(dayCell(page, "2026-12-09"));
    await expect(page.getByTestId("move-refusal")).toContainText("being sent right now");
    // The library draws the card back on its own schedule after `revert()`, which the page calls before it shows the
    // reason, so the day is polled instead of read once.
    await expect.poll(dayOfCard).toBe(before);
  });
});

// A drop in the week view is an instant in the viewer's zone, stored as the wall time of the post's own zone: a viewer in
// New York dropping the 09:00 UTC post on the next day at the same slot sends 09:00 UTC, whatever the offset between them.
test("a drop in the week view from a viewer outside UTC is stored in the post's zone", async ({
  browser,
}) => {
  const screen = SCREENS.find((candidate) => candidate.id === "calendar");
  if (screen === undefined) throw new Error("the catalogue has no calendar screen");
  await inPage(browser, { audience: "founder", locale: "en", theme: "light" }, async (page) => {
    await openScreen(page, screen, browser);
    // Added after the screen's own UTC setting, so it is the one that applies once the page is loaded again.
    await page.addInitScript(() => localStorage.setItem("shoutory.zone", "America/New_York"));
    let sent: { local_due: string; due_tz: string } | null = null;
    await page.route("**/posts/*/reschedule", (route) => {
      sent = route.request().postDataJSON();
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          data: { post_id: "post", variant_id: "variant", due_at: "x", due_tz: "UTC" },
        }),
      });
    });
    await page.reload();
    await expect(page.getByTestId("calendar-page")).toHaveAttribute("data-view", "week");
    const card = page.locator(EVENT).first();
    // The header and the all-day row come first in the document, the time lane last.
    const column = page.locator("[data-date='2026-12-03']").last();
    await expect(card).toBeVisible();
    await expect(column).toBeVisible();
    const at = await card.boundingBox();
    const lane = await column.boundingBox();
    if (at === null || lane === null) throw new Error("the grid did not draw the card or the next day");
    const middle = at.y + at.height / 2;
    await card.dragTo(column, {
      targetPosition: { x: lane.width / 2, y: middle - lane.y },
    });
    await expect
      .poll(() => sent)
      .toEqual(expect.objectContaining({ local_due: "2026-12-03T09:00", due_tz: "UTC" }));
  });
});

// The move is read by every open calendar of the workspace through the live stream, with no reload.
test("a drag to another day reaches a second tab by the live stream", async ({ page }) => {
  const { workspace } = await loadFounder();
  const channel = await CONNECTORS.mastodon(page, workspace.id);
  await page.goto(`/w/${workspace.id}/posts/new`);
  await pickerRow(page, channel).click();
  await page.getByTestId("composer-base").fill("A post that is dragged to another day");
  const when = localWhen(3 * DAY);
  await page.getByTestId("schedule-when").fill(when);
  await page.getByTestId("schedule-submit").click();
  await expect(page.getByTestId("schedule-done")).toBeVisible();

  const day = when.slice(0, 10);
  const next = new Date(`${day}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const target = next.toISOString().slice(0, 10);
  const calendar = `/w/${workspace.id}/calendar?view=month&date=${day}`;
  await page.goto(calendar);
  const second = await page.context().newPage();
  await second.goto(calendar);
  await expect(second.locator(EVENT).first()).toBeVisible();
  const seen = second.waitForResponse(
    async (response) => response.url().includes("/calendar?") && (await response.text()).includes(target),
  );
  await page.locator(EVENT).first().dragTo(dayCell(page, target));
  await seen;
});
