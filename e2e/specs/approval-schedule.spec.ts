import { type APIRequestContext, type Browser, expect, type Page, test } from "@playwright/test";
import { asMember, type Member, memberId, requireApproval, signedIn } from "../support/approval";
import { createClient, createMember, loadFounder } from "../support/journey";
import { CONNECTORS, localWhen, pickerRow } from "../support/publishing";
import { axeViolations, inPage } from "../support/quality";
import { APP_ORIGIN } from "../support/stack";

// A post an approval policy covers, from the composer to the policy's turn-off, on the real API: the schedule button asks
// for approval instead of scheduling, the policy editor counts the post that waits, and turning approval off puts the
// post on the schedule.
test.describe.configure({ mode: "serial" });

const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const policyUrl = (workspace: string) => `/api/v1/workspaces/${workspace}/approval-policy`;
const TEXT = "A post that needs a second pair of eyes";
const DAY = 24 * 60 * 60;
// An item of the grid, not the scrolling region or the page body, which also hold a card and take the keyboard.
const EVENT = "[data-testid='calendar-grid'] [tabindex]:has([data-testid='calendar-card'])";

interface World {
  workspace: string;
  channel: string;
  editor: Member;
  approver: string;
}
let made: Promise<World> | undefined;

// The tests run in a client workspace of their own, so the policy and the posts never reach the founder's workspace that
// the journeys after this file share. A marked Editor writes every post and the approver is a second person invited
// there as Approver: no role is changed and no step-up code of the founder is spent.
function world(page: Page, browser: Browser, request: APIRequestContext): Promise<World> {
  made ??= (async () => {
    const founder = await loadFounder();
    const client = await createClient(page, `Approval client ${founder.account.tag}`);
    const person = await createMember({
      browser,
      inviter: page,
      label: "approver",
      workspaces: [client],
      role: "approver",
    });
    const writer = await createMember({
      browser,
      inviter: page,
      label: "approval-schedule-editor",
      workspaces: [client],
      role: "editor",
    });
    await requireApproval(request, client.id, writer.account.name);
    return {
      workspace: client.id,
      channel: await CONNECTORS.mastodon(page, client.id),
      editor: await signedIn(browser, { ...writer, label: "approval-schedule-editor" }),
      approver: await memberId(request, client.id, person.account.name),
    };
  })();
  return made;
}

async function coverEverything(request: APIRequestContext, { workspace, approver }: World) {
  const held = await request.get(policyUrl(workspace));
  const version = ((await held.json()) as { data: { policy: { version: number } | null } }).data.policy
    ?.version;
  const saved = await request.put(policyUrl(workspace), {
    headers: WEB_CLIENT,
    data: {
      expected_version: version ?? null,
      deletes_need_approval: true,
      covered_origins: null,
      steps: [{ kind: "members", min_approvals: 1, approver_ids: [approver] }],
    },
  });
  expect(saved.status()).toBe(200);
}

test("scheduling a covered post asks for approval, and turning approval off puts it on the schedule", async ({
  browser,
  page,
  request,
}) => {
  const place = await world(page, browser, request);
  const { channel } = place;
  const workspace = { id: place.workspace };
  await coverEverything(request, place);

  const when = localWhen(600);
  await asMember(browser, place.editor, async (editing) => {
    await editing.goto(`/w/${workspace.id}/posts/new`);
    await pickerRow(editing, channel).click();
    await editing.getByTestId("composer-base").fill(TEXT);
    await editing.getByTestId("schedule-when").fill(when);
    await expect(editing.getByTestId("schedule-submit")).toHaveText("Submit for approval");
    await editing.getByTestId("schedule-submit").click();
    await expect(editing.getByTestId("approval-submitted")).toContainText("Submitted for approval");
    await expect(editing.getByTestId("schedule-done")).toHaveCount(0);
  });

  await page.goto(`/w/${workspace.id}/settings/approval-policy`);
  await page.getByTestId("approval-off").click();
  await expect(page.getByTestId("approval-waiting")).toContainText("1 post waiting for approval");
  await page.getByTestId("approval-off-confirm").click();
  await expect(page.getByTestId("approval-start")).toBeVisible();

  // Ten minutes ahead can fall on the next day, even in the next week, so the calendar opens on the post's own day.
  await page.goto(`/w/${workspace.id}/calendar?view=week&date=${when.slice(0, 10)}`);
  await expect(page.getByTestId("calendar-card").filter({ hasText: TEXT })).toBeVisible();
  expect(await stateOf(request, workspace.id, TEXT)).toBe("scheduled");
});

async function stateOf(request: APIRequestContext, workspace: string, text: string) {
  const from = new Date(Date.now() - DAY * 1000).toISOString();
  const to = new Date(Date.now() + 30 * DAY * 1000).toISOString();
  const read = await request.get(
    `/api/v1/workspaces/${workspace}/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
  );
  const items = ((await read.json()) as { data: { items: { excerpt: string | null; state: string }[] } }).data
    .items;
  return items.find((item) => item.excerpt?.includes(text))?.state;
}

// A covered post that is already on the schedule is dragged to another day: the card goes back, nothing is sent, and the
// form that asks for the confirmation opens, with no accessibility violation, in each language.
test("dragging a covered post on the calendar opens the confirmation first, in each language", async ({
  browser,
  page,
  request,
}) => {
  const place = await world(page, browser, request);
  const { channel } = place;
  const workspace = { id: place.workspace };
  const when = localWhen(3 * DAY);
  const day = when.slice(0, 10);
  const locales = ["en", "ar"] as const;
  // Both posts go on the schedule before the policy exists, so the policy covers posts that are already scheduled.
  await asMember(browser, place.editor, async (editing) => {
    for (const locale of locales) {
      await editing.goto(`/w/${workspace.id}/posts/new`);
      await pickerRow(editing, channel).click();
      await editing.getByTestId("composer-base").fill(`${TEXT} to drag ${locale}`);
      await editing.getByTestId("schedule-when").fill(when);
      await editing.getByTestId("schedule-submit").click();
      await expect(editing.getByTestId("schedule-done")).toBeVisible();
    }
  });
  await coverEverything(request, place);

  const next = new Date(`${day}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const target = next.toISOString().slice(0, 10);
  for (const locale of locales) {
    await inPage(browser, { audience: "founder", locale, theme: "light" }, async (calendar) => {
      let moves = 0;
      await calendar.route("**/posts/*/reschedule", (route) => {
        moves += 1;
        return route.continue();
      });
      await calendar.goto(`/w/${workspace.id}/calendar?view=month&date=${day}`);
      const card = calendar.locator(EVENT).filter({ hasText: `${TEXT} to drag ${locale}` });
      await expect(card).toBeVisible();
      await card.dragTo(calendar.locator(`[data-date='${target}']`).first());
      await expect(calendar.getByTestId("reschedule-approval-note")).toBeVisible();
      expect(await axeViolations(calendar)).toEqual([]);
      expect(moves).toBe(0);
    });
  }
});
