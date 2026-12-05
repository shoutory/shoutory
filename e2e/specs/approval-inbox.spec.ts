import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import {
  createClient,
  createMember,
  loadFounder,
  memberHeaders,
  memberStatePath,
  signInWithCode,
} from "../support/journey";
import { CONNECTORS, localWhen, pickerRow } from "../support/publishing";
import { waitForFreshCode } from "../support/restore";
import { setPreferences } from "../support/screens";
import { APP_ORIGIN } from "../support/stack";

// The approver's side of a covered post, on the real API: the request waits in the inbox, is approved from its own screen
// and leaves the inbox; a post its author changes and submits again replaces its request, and the old request's screen
// offers no decision and links to the new one. The
// screens' states, accessibility and layout come from the screen catalogue.
test.describe.configure({ mode: "serial" });

const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const LABEL = "approval-inbox";
const FIRST = "A post the approver decides on";
const SECOND = "A post its author changes after submitting";
const BELL_POST = "A post that reaches the bell";

interface World {
  workspace: string;
  channel: string;
  secret: string;
  account: Awaited<ReturnType<typeof createMember>>["account"];
}
let made: Promise<World> | undefined;

// A client workspace of its own, so the policy and the posts never reach the founder's workspace that the journeys after
// this file share. The founder writes every post; the approver is a second person invited there as Approver, so no role
// is changed and no step-up code of the founder is spent.
function world(page: Page, browser: Browser, request: APIRequestContext): Promise<World> {
  made ??= (async () => {
    const founder = await loadFounder();
    const client = await createClient(page, `Approval inbox client ${founder.account.tag}`);
    const person = await createMember({
      browser,
      inviter: page,
      label: LABEL,
      workspaces: [client],
      role: "approver",
    });
    const members = await request.get(`/api/v1/workspaces/${client.id}/members?limit=100`);
    const list = ((await members.json()) as { data: { user_id: string; name: string }[] }).data;
    const approver = list.find((member) => member.name === person.account.name)?.user_id;
    if (approver === undefined)
      throw new Error("the invited approver is not a member of the client workspace");
    const url = `/api/v1/workspaces/${client.id}/approval-policy`;
    const saved = await request.put(url, {
      headers: WEB_CLIENT,
      data: {
        expected_version: null,
        allow_owner_override: false,
        deletes_need_approval: true,
        covered_origins: null,
        steps: [{ kind: "members", min_approvals: 1, approver_ids: [approver] }],
      },
    });
    expect(saved.status()).toBe(200);
    return {
      workspace: client.id,
      channel: await CONNECTORS.mastodon(page, client.id),
      secret: person.secret,
      account: person.account,
    };
  })();
  return made;
}

async function submit(page: Page, place: World, text: string) {
  await page.goto(`/w/${place.workspace}/posts/new`);
  await pickerRow(page, place.channel).click();
  await page.getByTestId("composer-base").fill(text);
  await page.getByTestId("schedule-when").fill(localWhen(900));
  await page.getByTestId("schedule-submit").click();
  await expect(page.getByTestId("approval-submitted")).toBeVisible();
}

type Session = Awaited<ReturnType<BrowserContext["storageState"]>>;
let approverSession: Promise<Session> | undefined;

// The approver signs in with a code once for the whole file: a second factor accepts a few codes in one 30-second step,
// so every test takes a context that carries that session instead of signing in again.
function signedInApprover(browser: Browser, place: World): Promise<Session> {
  approverSession ??= (async () => {
    await waitForFreshCode(memberStatePath(LABEL));
    const context = await browser.newContext({
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: memberHeaders(LABEL),
    });
    try {
      const page = await context.newPage();
      await setPreferences(page, "en", "light");
      await signInWithCode(page, place.account, place.secret);
      return await context.storageState();
    } finally {
      await context.close();
    }
  })();
  return approverSession;
}

async function asApprover<T>(browser: Browser, place: World, use: (page: Page) => Promise<T>): Promise<T> {
  const context = await browser.newContext({
    storageState: await signedInApprover(browser, place),
    extraHTTPHeaders: memberHeaders(LABEL),
  });
  try {
    const page = await context.newPage();
    await setPreferences(page, "en", "light");
    return await use(page);
  } finally {
    await context.close();
  }
}

const rowOf = (page: Page, text: string) => page.getByTestId("approval-row").filter({ hasText: text });

test("an approver approves from the request screen and the request leaves the inbox", async ({
  browser,
  page,
  request,
}) => {
  const place = await world(page, browser, request);
  await submit(page, place, FIRST);
  await submit(page, place, SECOND);
  await asApprover(browser, place, async (approver) => {
    const inbox = `/w/${place.workspace}/approvals`;
    await approver.goto(inbox);
    await expect(rowOf(approver, FIRST)).toBeVisible();
    await approver.keyboard.press("Tab");
    await rowOf(approver, FIRST).getByRole("link").click();
    await expect(approver.getByTestId("approval-request")).toBeVisible();
    await expect(approver.getByTestId("approval-text")).toContainText(FIRST);
    await approver.getByTestId("approval-approve").focus();
    await approver.keyboard.press("Enter");
    await expect(approver.getByTestId("approval-said")).toContainText("Approved version");
    await approver.goto(inbox);
    await expect(rowOf(approver, FIRST)).toHaveCount(0);
    await expect(rowOf(approver, SECOND)).toBeVisible();
  });
});

test("a post its author changes and submits again replaces the request and offers the new one", async ({
  browser,
  page,
  request,
}) => {
  const place = await world(page, browser, request);
  await asApprover(browser, place, async (approver) => {
    const listed = await approver.request.get(`/api/v1/workspaces/${place.workspace}/approval-requests`);
    const items = (
      (await listed.json()) as { data: { items: { post_id: string; request_id: string; preview: string }[] } }
    ).data.items;
    const old = items.find((item) => item.preview.includes(SECOND));
    if (old === undefined) throw new Error("the second request is not in the approver's inbox");

    await page.goto(`/w/${place.workspace}/posts/${old.post_id}`);
    await page.getByTestId("action-edit").click();
    await page.getByTestId("composer-base").fill(`${SECOND}, now with a correction`);
    await expect(page.getByTestId("save-indicator")).toHaveAttribute("data-state", "saved");
    await page.getByTestId("schedule-submit").click();
    const confirm = page.getByTestId("approval-reset-note");
    if (await confirm.isVisible()) await page.getByTestId("schedule-submit").click();
    await expect(page.getByTestId("approval-submitted")).toBeVisible();

    const here = `/w/${place.workspace}/approvals`;
    await approver.goto(`${here}/${old.request_id}`);
    const next = approver.getByTestId("approval-successor");
    await expect(next).toBeVisible();
    for (const id of ["approval-approve", "approval-reject", "approval-request-changes"]) {
      await expect(approver.getByTestId(id)).toHaveAttribute("aria-disabled", "true");
    }
    await next.click();
    await expect(approver.getByTestId("approval-request")).toBeVisible();
    await expect(approver).not.toHaveURL(new RegExp(`${old.request_id}$`));
    await expect(approver.getByTestId("approval-stale")).toHaveCount(0);
    await expect(approver.getByTestId("approval-approve")).not.toHaveAttribute("aria-disabled", "true");
  });
});

test("the bell of an approver shows a new approval request without a reload and marks it read", async ({
  browser,
  page,
  request,
}) => {
  const place = await world(page, browser, request);
  await asApprover(browser, place, async (approver) => {
    const bell = approver.getByTestId("bell");
    await approver.goto(`/w/${place.workspace}/approvals`);
    await bell.click();
    const panel = approver.getByRole("dialog", { name: "Notifications" });
    await expect(panel).toBeVisible();

    await submit(page, place, BELL_POST);
    const listed = await approver.request.get(`/api/v1/workspaces/${place.workspace}/approval-requests`);
    const items = ((await listed.json()) as { data: { items: { request_id: string; preview: string }[] } })
      .data.items;
    const made = items.find((item) => item.preview.includes(BELL_POST));
    if (made === undefined) throw new Error("the new request is not in the approver's inbox");

    // The open panel gets the newest item from the stream, with no reload. Marking waits for it: what the panel has not
    // shown is not marked, so the requests of the earlier tests, written a little after them, are all older than it.
    const newest = panel.locator(`a[href$="/approvals/${made.request_id}"]`);
    await expect(newest).toBeVisible();
    await expect(bell).toHaveAccessibleName(/ unread$/);
    await approver.getByTestId("bell-read-all").click();
    await expect(bell).toHaveAccessibleName("Notifications");
  });
});
