import { type APIRequestContext, type Browser, expect, type Page, test } from "@playwright/test";
import { asMember, type Member, memberId, requireApproval, signedIn } from "../support/approval";
import { ledgerRows } from "../support/control";
import { createClient, createMember, loadFounder } from "../support/journey";
import { CONNECTORS, localWhen, pickerRow } from "../support/publishing";
import { axeViolations } from "../support/quality";
import { setPreferences } from "../support/screens";
import { APP_ORIGIN } from "../support/stack";

// The approver's side of a covered post, on the real API: the request waits in the inbox, is approved from its own screen
// and leaves the inbox; a post its author changes and submits again replaces its request, and the old request's screen
// offers no decision and links to the new one. The
// screens' states, accessibility and layout come from the screen catalogue.
test.describe.configure({ mode: "serial" });

const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const FIRST = "A post the approver decides on";
const SECOND = "A post its author changes after submitting";
const BELL_POST = "A post that reaches the bell";

interface World {
  organization: string;
  workspace: string;
  channel: string;
  editor: Member;
  approver: Member;
}
let made: Promise<World> | undefined;

// A client workspace of its own, so the policy and the posts never reach the founder's workspace that the journeys after
// this file share. A marked Editor writes every post; the approver is a second person invited there as Approver, so no
// role is changed and no step-up code of the founder is spent.
function world(page: Page, browser: Browser, request: APIRequestContext): Promise<World> {
  made ??= (async () => {
    const founder = await loadFounder();
    const client = await createClient(page, `Approval inbox client ${founder.account.tag}`);
    const invite = async (label: string, role: string) => ({
      ...(await createMember({ browser, inviter: page, label, workspaces: [client], role })),
      label,
    });
    const invitedEditor = await invite("approval-inbox-editor", "editor");
    const invitedApprover = await invite("approval-inbox", "approver");
    await requireApproval(request, client.id, invitedEditor.account.name);
    // Each waits for its own fresh code, so they wait together.
    const [editor, approver] = await Promise.all([
      signedIn(browser, invitedEditor),
      signedIn(browser, invitedApprover),
    ]);
    const approverId = await memberId(request, client.id, approver.account.name);
    const url = `/api/v1/workspaces/${client.id}/approval-policy`;
    const saved = await request.put(url, {
      headers: WEB_CLIENT,
      data: {
        expected_version: null,
        deletes_need_approval: true,
        covered_origins: null,
        steps: [{ kind: "members", min_approvals: 1, approver_ids: [approverId] }],
      },
    });
    expect(saved.status()).toBe(200);
    const channel = await CONNECTORS.mastodon(page, client.id);
    return { organization: client.organization, workspace: client.id, channel, editor, approver };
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

const rowOf = (page: Page, text: string) => page.getByTestId("approval-row").filter({ hasText: text });

test("an approver approves from the request screen and the request leaves the inbox", async ({
  browser,
  page,
  request,
}) => {
  const place = await world(page, browser, request);
  await asMember(browser, place.editor, async (editing) => {
    await submit(editing, place, FIRST);
    await submit(editing, place, SECOND);
  });
  await asMember(browser, place.approver, async (approver) => {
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
  await asMember(browser, place.approver, async (approver) => {
    const listed = await approver.request.get(`/api/v1/workspaces/${place.workspace}/approval-requests`);
    const items = (
      (await listed.json()) as { data: { items: { post_id: string; request_id: string; preview: string }[] } }
    ).data.items;
    const old = items.find((item) => item.preview.includes(SECOND));
    if (old === undefined) throw new Error("the second request is not in the approver's inbox");

    await asMember(browser, place.editor, async (editing) => {
      await editing.goto(`/w/${place.workspace}/posts/${old.post_id}`);
      await editing.getByTestId("action-edit").click();
      await editing.getByTestId("composer-base").fill(`${SECOND}, now with a correction`);
      await expect(editing.getByTestId("save-indicator")).toHaveAttribute("data-state", "saved");
      await editing.getByTestId("schedule-submit").click();
      const confirm = editing.getByTestId("approval-reset-note");
      if (await confirm.isVisible()) await editing.getByTestId("schedule-submit").click();
      await expect(editing.getByTestId("approval-submitted")).toBeVisible();
    });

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

const MARKED_POST = "A post AI helped to write";
const MARK_WORDS = { en: "Written with AI help", ar: "كُتب بمساعدة الذكاء الاصطناعي" };

// The stack has no AI provider, so the mark is written into the version as the server records it.
const markVersion = (postId: string) =>
  ledgerRows(
    `UPDATE app.post_versions AS v SET snapshot = jsonb_set(v.snapshot, '{draft,variants,0,ai_assisted}',
       '{"level": "some", "generation_ids": []}') FROM app.posts AS p
     WHERE p.id = '${postId}' AND v.id = p.current_version_id`,
  );

test("an approver reads in words that AI helped to write a post, in both languages", async ({
  browser,
  page,
  request,
}) => {
  const place = await world(page, browser, request);
  await asMember(browser, place.editor, (editing) => submit(editing, place, MARKED_POST));
  await asMember(browser, place.approver, async (approver) => {
    const listed = await approver.request.get(`/api/v1/workspaces/${place.workspace}/approval-requests`);
    const items = (
      (await listed.json()) as { data: { items: { post_id: string; request_id: string; preview: string }[] } }
    ).data.items;
    const made = items.find((item) => item.preview.includes(MARKED_POST));
    if (made === undefined) throw new Error("the marked post's request is not in the approver's inbox");
    markVersion(made.post_id);
    for (const language of ["en", "ar"] as const) {
      await setPreferences(approver, language, "light");
      await approver.goto(`/w/${place.workspace}/approvals`);
      await expect(rowOf(approver, MARKED_POST).getByTestId("ai-mark")).toHaveText(MARK_WORDS[language]);
      expect(await axeViolations(approver)).toEqual([]);
      await approver.goto(`/w/${place.workspace}/approvals/${made.request_id}`);
      await expect(approver.getByTestId("ai-mark")).toHaveText(MARK_WORDS[language]);
      expect(await axeViolations(approver)).toEqual([]);
    }
  });
  await page.goto(`/o/${place.organization}/approvals`);
  await expect(page.getByTestId("all-approvals-row").filter({ hasText: MARKED_POST })).toContainText(
    MARK_WORDS.en,
  );
});

test("the bell of an approver shows a new approval request without a reload and marks it read", async ({
  browser,
  page,
  request,
}) => {
  const place = await world(page, browser, request);
  await asMember(browser, place.approver, async (approver) => {
    const bell = approver.getByTestId("bell");
    await approver.goto(`/w/${place.workspace}/approvals`);
    await bell.click();
    const panel = approver.getByRole("dialog", { name: "Notifications" });
    await expect(panel).toBeVisible();

    await asMember(browser, place.editor, (editing) => submit(editing, place, BELL_POST));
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
