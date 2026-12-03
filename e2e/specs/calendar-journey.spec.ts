import { expect, type Page, test } from "@playwright/test";
import { FEED_HOST } from "../fixtures/simulators-plan";
import {
  type Account,
  createMember,
  loadFounder,
  memberHeaders,
  signIn,
  workspaceIdOf,
} from "../support/journey";
import { CONNECTORS, errorLeaks, localWhen, pickerRow, watchErrors } from "../support/publishing";
import { nextTotp } from "../support/totp";

// Journey: the scheduling features each reach the calendar. A new member with an organization of their own does every
// step, so the daily rule's posts never land in the founder's workspace that other specs read. Nothing here publishes:
// every date is at least three days ahead. The feed is added first and the rule second because the worker reads and
// expands once a minute, so those two waits run while the other steps are done.
const STAMP = Date.now();
const DAY = 24 * 60 * 60;
const RULE_TEXT = `Wiring rule ${STAMP}`;
const QUEUE_NAME = `Wiring queue ${STAMP}`;
const QUEUE_TEXT = `Wiring queue post ${STAMP}`;
const CSV_TEXTS = [1, 2, 3].map((number) => `Wiring import ${number} ${STAMP}`);
// Each wait on the worker's minute is bounded here so that, with the setup, the whole journey stays inside the project timeout.
const WAIT_MS = 100_000;

const CARD = "[data-testid='calendar-card']";
// An item of the grid, not the scrolling region or the page body, which also hold a card and take the keyboard.
const EVENT = "[data-testid='calendar-grid'] [tabindex]:has([data-testid='calendar-card'])";

const dayOfInstant = (instant: string): string => localWhen(0, new Date(instant)).slice(0, 10);
const cardOn = (page: Page, day: string, text: string) =>
  page.locator(`[data-date='${day}']`).locator(CARD).filter({ hasText: text });
const weekOf = (workspace: string, day: string) => `/w/${workspace}/calendar?view=week&date=${day}`;

async function startOrganization(page: Page, account: Account, secret: string): Promise<string> {
  await signIn(page, account);
  await page.waitForURL(/\/mfa/);
  await page.getByTestId("mfa-code").fill(await nextTotp(secret));
  await page.getByTestId("mfa-submit").click();
  await page.getByTestId("onboarding-organization").fill(`Wiring organization ${account.tag}`);
  await page.getByTestId("onboarding-workspace").fill(`Wiring workspace ${account.tag}`);
  await page.getByTestId("onboarding-type-personal").click();
  await page.getByTestId("onboarding-create").click();
  await page.getByTestId("onboarding-later").click();
  await page.waitForURL(/\/w\//);
  return workspaceIdOf(page.url());
}

async function addFeed(page: Page, workspace: string): Promise<void> {
  await page.goto(`/w/${workspace}/rss`);
  await page.getByTestId("rss-add").click();
  await page.getByTestId("rss-url").fill(`https://${FEED_HOST}/wiring-${STAMP}.xml`);
  const channel = page.getByTestId("rss-channel").first();
  await channel.click();
  await expect(channel.locator("input")).toBeChecked();
  await page.getByTestId("rss-add-submit").click();
  await expect(page.getByTestId("rss-row").filter({ hasText: FEED_HOST })).toBeVisible();
}

async function draftOf(page: Page, workspace: string, channel: string, text: string): Promise<void> {
  await page.goto(`/w/${workspace}/posts/new`);
  await pickerRow(page, channel).click();
  await page.getByTestId("composer-base").fill(text);
  await expect(page.getByTestId("save-indicator")).toHaveAttribute("data-state", "saved");
}

async function addRule(page: Page, workspace: string, start: string): Promise<void> {
  await page.goto(`/w/${workspace}/recurring`);
  await page.getByTestId("recurring-new").click();
  await page.getByTestId("recurring-name").fill(RULE_TEXT);
  await page.getByTestId("recurring-template").click();
  await page.getByRole("option", { name: RULE_TEXT }).click();
  await page.getByTestId("recurring-freq").click();
  await page.getByTestId("recurring-freq-DAILY").click();
  await page.getByTestId("recurring-time").fill("11:00");
  await page.getByTestId("recurring-start").fill(start);
  await page.getByTestId("recurring-save").click();
  await expect(page.getByTestId("recurring-notice")).toBeVisible();
}

async function makeQueue(page: Page, workspace: string): Promise<void> {
  await page.goto(`/w/${workspace}/queues`);
  await page.getByTestId("queue-new").click();
  await page.getByTestId("queue-name").fill(QUEUE_NAME);
  const box = page.getByTestId("queue-channel");
  await expect(box).toHaveCount(1);
  await box.click();
  await expect(box.locator("input")).toBeChecked();
  await page.getByTestId("queue-add-slot").click();
  await page.getByTestId("queue-save").click();
  await expect(page.getByTestId("queue-editor")).toBeHidden();
}

// The last offered slot, never the next one, which can fall due while the run goes on. Answers the day it is on.
async function addToQueue(page: Page, workspace: string, channel: string): Promise<string> {
  await draftOf(page, workspace, channel, QUEUE_TEXT);
  await page.getByTestId("queue-add").click();
  await page.getByTestId("queue-choose").click();
  await page.getByRole("option", { name: QUEUE_NAME }).click();
  await page.getByTestId("queue-mode-pick").click();
  const last = page.getByTestId("queue-slot-choice").last();
  await expect(last).toBeVisible();
  const instant = await last.locator("time").getAttribute("datetime");
  if (instant === null) throw new Error("the offered slot has no time");
  await last.click();
  await page.getByTestId("queue-add-confirm").click();
  await expect(page.getByTestId("queue-added")).toBeVisible();
  return dayOfInstant(instant);
}

// Moves the card to a day beside its own that the week shows: the day changes and the time snaps to the drop point.
// The runner, the browser and the workspace zone are all UTC in CI, which is why the runner's dates match the calendar's.
async function dragToNeighbour(page: Page, workspace: string, day: string): Promise<string> {
  await page.goto(weekOf(workspace, day));
  const card = page.locator(EVENT).filter({ hasText: QUEUE_TEXT });
  await expect(card).toBeVisible();
  const step = (by: number) => {
    const moved = new Date(`${day}T12:00:00Z`);
    moved.setUTCDate(moved.getUTCDate() + by);
    return moved.toISOString().slice(0, 10);
  };
  const target = (await page.locator(`[data-date='${step(1)}']`).count()) > 0 ? step(1) : step(-1);
  const column = page.locator(`[data-date='${target}']`).last();
  await expect(column).toBeVisible();
  const at = await card.boundingBox();
  const lane = await column.boundingBox();
  if (at === null || lane === null) throw new Error("the grid did not draw the card or the day");
  const answered = page.waitForResponse(
    (answer) => answer.url().includes("/reschedule") && answer.request().method() === "POST",
  );
  await card.dragTo(column, { targetPosition: { x: lane.width / 2, y: at.y + at.height / 2 - lane.y } });
  expect((await answered).ok(), "the move was accepted").toBe(true);
  return target;
}

async function importRows(page: Page, workspace: string, channel: string, day: string): Promise<void> {
  await page.goto(`/w/${workspace}/import`);
  const rows = CSV_TEXTS.map((text, at) => `${channel},${day},${12 + at}:00,${text}`);
  await page.locator('input[type="file"]').setInputFiles({
    name: "posts.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(`channels,local_date,local_time,text\n${rows.join("\n")}\n`),
  });
  await expect(page.getByTestId("import-valid-count")).toHaveText("3 rows are valid");
  await page.getByTestId("import-commit").click();
  await expect(page.getByTestId("import-imported")).toHaveText("3 posts were scheduled");
}

// The calendar is read again until the card is on the day: the move, the import and the rule's expansion all land after
// the page that asked for them.
async function expectOnDay(page: Page, workspace: string, day: string, text: string, timeout: number) {
  await expect
    .poll(
      async () => {
        const read = page.waitForResponse(
          (answer) => answer.url().includes("/calendar?") && answer.status() === 200,
        );
        await page.goto(weekOf(workspace, day));
        await read;
        await page.getByTestId("calendar-grid").waitFor();
        await expect(cardOn(page, day, text).first()).toBeVisible();
        return cardOn(page, day, text).count();
      },
      { timeout, intervals: [5000] },
    )
    .toBeGreaterThan(0);
}

async function expectFeedRead(page: Page, workspace: string): Promise<void> {
  await page.goto(`/w/${workspace}/rss`);
  const row = page.getByTestId("rss-row").filter({ hasText: FEED_HOST });
  await expect
    .poll(
      async () => {
        await page.reload();
        await row.waitFor();
        return (await row.getByTestId("rss-status").textContent()) ?? "";
      },
      { timeout: WAIT_MS, intervals: [10_000] },
    )
    .toContain("Read normally");
  await expect(row.getByTestId("rss-counts")).toHaveText("0 drafts made of 2 items listed");
}

test("Scheduling wiring: a recurring post, a queue post moved by drag and a 3-row CSV import appear in the calendar and an RSS feed is read", async ({
  browser,
  page,
}) => {
  const { workspace: founder } = await loadFounder();
  const label = "wiring";
  const { account, secret } = await createMember({
    browser,
    inviter: page,
    label,
    workspaces: [founder],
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
    const workspace = await startOrganization(mine, account, secret);
    const channel = await CONNECTORS.mastodon(mine, workspace);

    await addFeed(mine, workspace);

    const start = localWhen(4 * DAY).slice(0, 10);
    await draftOf(mine, workspace, channel, RULE_TEXT);
    await addRule(mine, workspace, start);

    await makeQueue(mine, workspace);
    const slotDay = await addToQueue(mine, workspace, channel);
    const movedTo = await dragToNeighbour(mine, workspace, slotDay);
    await expectOnDay(mine, workspace, movedTo, QUEUE_TEXT, 30_000);

    const importDay = localWhen(20 * DAY).slice(0, 10);
    await importRows(mine, workspace, channel, importDay);
    for (const text of CSV_TEXTS) await expectOnDay(mine, workspace, importDay, text, 30_000);

    await expectOnDay(mine, workspace, start, RULE_TEXT, WAIT_MS);
    await expectFeedRead(mine, workspace);
  } finally {
    await context.close();
  }
  expect(await errorLeaks(errors), "no error body holds a secret").toEqual([]);
});
