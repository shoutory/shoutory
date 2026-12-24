import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { asMember, type Member, memberId, requireApproval, signedIn } from "../support/approval";
import { closeAuditDays, ledgerRows, seen } from "../support/control";
import { createMember, founderClient, loadFounder, memberHeaders, newAccount } from "../support/journey";
import { waitForLink } from "../support/mail";
import { CONNECTORS, localWhen, pickerRow, TICK_WAIT_MS } from "../support/publishing";
import { axeViolations } from "../support/quality";
import { setPreferences } from "../support/screens";
import { APP_ORIGIN } from "../support/stack";

// Journey 3 on the image: a client decides a post through a link in an email, a change to what was approved asks again,
// and the post is published once. The people are the real ones (an Admin, an Editor, an Approver, a client contact), the
// mail is read from the catcher, and the provider side is the simulator. Due time is the real clock.
test.describe.configure({ mode: "serial" });
// An action or a navigation has no limit of its own beyond the test's, so a control that never appears would hold the
// whole job; each of them fails after a minute at most, and the trace shows the page.
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });

const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
// The real clock: the Editor moves the post this far ahead, which leaves the Approver, the second mail and the client's
// last decision (about a minute and a half) before it is due, and the worker's tick sends it after that.
const PUBLISH_MARGIN_SECONDS = 240;
// Setup waits for a fresh code three times (a minute and a half each at most) and the publish waits for the due time and
// the tick, so the whole journey is expected inside twelve minutes and is stopped at fifteen.
const JOURNEY_TIMEOUT_MS = 15 * 60_000;
const EMPTY_STATE = { cookies: [], origins: [] };
// The portal's own date format in English: a short month, the day, the year, then the time.
const SHORT_DATE = /^[A-Z][a-z]{2} \d{1,2}, \d{4}/;

interface World {
  readonly workspace: string;
  readonly organization: string;
  readonly channel: string;
  readonly editor: Member;
  readonly approver: Member;
  readonly contact: string;
  readonly client: { readonly name: string; readonly email: string };
  readonly tag: string;
}

// The Admin builds the two steps in the editor: the approver first, then the client.
async function savePolicy(page: Page, workspace: string, approver: string, contact: string): Promise<void> {
  await page.goto(`/w/${workspace}/settings/approval-policy`);
  await page.getByTestId("approval-start").click();
  await page.getByTestId("approval-step-edit").click();
  await page.getByTestId("approval-kind-members").click();
  await page.locator(`[data-testid="approval-approver"][data-member="${approver}"]`).click();
  await page.getByTestId("approval-step-save").click();
  await page.getByTestId("approval-step-add").click();
  await page.getByTestId("approval-kind-portal").click();
  await page.locator(`[data-testid="approval-contact"][data-contact="${contact}"]`).click();
  await page.getByTestId("approval-step-save").click();
  await expect(page.getByTestId("approval-step")).toHaveCount(2);
  await expect(page.getByTestId("approval-step").nth(1)).toHaveAttribute("data-kind", "portal");
  await page.getByTestId("approval-save").click();
  await expect(page.getByTestId("approval-saved")).toBeVisible();
}

async function submitPost(page: Page, world: World, text: string): Promise<string> {
  await page.goto(`/w/${world.workspace}/posts/new`);
  await pickerRow(page, world.channel).click();
  await page.getByTestId("composer-base").fill(text);
  await page.getByTestId("schedule-when").fill(localWhen(3 * 24 * 60 * 60));
  await page.getByTestId("schedule-submit").click();
  await expect(page.getByTestId("approval-submitted")).toBeVisible();
  await page.getByTestId("schedule-open").click();
  await page.waitForURL(/\/posts\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname.split("/").at(-1) ?? "";
}

async function approveFirstStep(page: Page, workspace: string, text: string): Promise<void> {
  await page.goto(`/w/${workspace}/approvals`);
  await page.getByTestId("approval-row").filter({ hasText: text }).getByRole("link").click();
  await expect(page.getByTestId("approval-text")).toContainText(text);
  await page.getByTestId("approval-approve").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("approval-said")).toBeVisible();
}

// The Admin sends the client a link: the grant and its mail are one request.
async function issueGrant(request: APIRequestContext, workspace: string, contact: string): Promise<string> {
  const made = await request.post(`/api/v1/workspaces/${workspace}/portal/grants`, {
    headers: { ...WEB_CLIENT, "Idempotency-Key": `grant-${crypto.randomUUID()}` },
    data: { contact_id: contact, scope: "workspace_review_scope" },
  });
  expect(made.status()).toBe(201);
  return ((await made.json()) as { data: { id: string } }).data.id;
}

async function openedOn(
  request: APIRequestContext,
  workspace: string,
  grant: string,
): Promise<string | null | undefined> {
  const read = await request.get(`/api/v1/workspaces/${workspace}/portal/grants?limit=50`);
  const rows = ((await read.json()) as { data: { id: string; token_consumed_at: string | null }[] }).data;
  return rows.find((row) => row.id === grant)?.token_consumed_at;
}

async function clientPage(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ storageState: EMPTY_STATE });
  const page = await context.newPage();
  await setPreferences(page, "en", "light");
  return { context, page };
}

async function openLink(page: Page, link: string): Promise<void> {
  await page.goto(link);
  await page.getByTestId("review-open").click();
  await page.getByTestId("review-go").click();
  await expect(page.getByTestId("portal-waiting-title")).toBeVisible();
}

async function decide(page: Page, who: World["client"]): Promise<void> {
  await page.getByTestId("portal-approve").click();
  await page.getByTestId("identity-name").fill(who.name);
  await page.getByTestId("identity-email").fill(who.email);
  await page.getByTestId("identity-confirm").click();
}

const noViolations = async (page: Page, where: string) =>
  expect(await axeViolations(page), where).toEqual([]);

// The portal opens in the contact's language and the client's own switch changes it for the pages that follow, until the
// page is loaded again, so the journey never reloads between a switch and the check that needs it.
async function inLocale(page: Page, locale: "en" | "ar"): Promise<void> {
  const dir = locale === "ar" ? "rtl" : "ltr";
  if ((await page.locator("html").getAttribute("dir")) !== dir)
    await page.getByTestId("portal-language").click();
  await expect(page.locator("html")).toHaveAttribute("dir", dir);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
}

// The branding of the client's organization, set through the API: the portal reads it when a page loads.
const BRANDED = {
  product_name: "Review Agency",
  colours: {
    light: { primary: "#0b5fd1", on_primary: "#ffffff" },
    dark: { primary: "#9ec1ff", on_primary: "#000000" },
  },
  logo: null,
  sender: null,
};

// The journey has an organization of its own, so the branding it sets is never seen by another spec or baseline.
async function ownClient(
  page: Page,
  name: string,
): Promise<{ id: string; name: string; organization: string }> {
  const organization = await page.request.post("/api/v1/organizations", {
    headers: WEB_CLIENT,
    data: { name: `${name} agency`, type: "agency" },
  });
  expect(organization.status(), await organization.text()).toBe(201);
  const organizationId = ((await organization.json()) as { data: { id: string } }).data.id;
  const workspace = await page.request.post("/api/v1/workspaces", {
    headers: WEB_CLIENT,
    data: { organization_id: organizationId, name, default_tz: "UTC" },
  });
  expect(workspace.status(), await workspace.text()).toBe(201);
  const id = ((await workspace.json()) as { data: { id: string } }).data.id;
  await page.goto(`/w/${id}`);
  return { id, name, organization: organizationId };
}

async function setBranding(request: APIRequestContext, organization: string, body: object): Promise<void> {
  const saved = await request.put(`/api/v1/organizations/${organization}/branding`, {
    headers: WEB_CLIENT,
    data: body,
  });
  expect(saved.status(), await saved.text()).toBe(200);
}

interface Target {
  readonly operation: { readonly state: string } | null;
}

async function targetsOf(request: APIRequestContext, workspace: string, post: string): Promise<Target[]> {
  const read = await request.get(`/api/v1/workspaces/${workspace}/posts/${post}`);
  return ((await read.json()) as { data: { targets: Target[] } }).data.targets;
}

// The client workspace with its people: the agency's owner is the Admin, and the contact is the client.
async function setUp(page: Page, browser: Browser, request: APIRequestContext): Promise<World> {
  const tag = (await loadFounder()).account.tag;
  const made = await ownClient(page, `Approval client ${tag}`);
  const channel = await CONNECTORS.mastodon(page, made.id);
  const invite = (label: string, role: string) =>
    createMember({ browser, inviter: page, label, workspaces: [made], role }).then((one) => ({
      ...one,
      label,
    }));
  const invitedEditor = await invite("review-editor", "editor");
  const invitedApprover = await invite("review-approver", "approver");
  // Only a marked person's posts wait, and the agency's owner is never marked.
  await requireApproval(request, made.id, invitedEditor.account.name);
  // Each waits for its own fresh code, so they wait together.
  const [editor, approver] = await Promise.all([
    signedIn(browser, invitedEditor),
    signedIn(browser, invitedApprover),
  ]);
  const person = newAccount("review-client");
  const added = await request.post(`/api/v1/workspaces/${made.id}/portal/contacts`, {
    headers: WEB_CLIENT,
    data: { email: person.email, display_name: person.name, locale: "en" },
  });
  expect(added.status()).toBe(201);
  const contact = ((await added.json()) as { data: { id: string } }).data.id;
  await savePolicy(page, made.id, await memberId(request, made.id, approver.account.name), contact);
  return {
    workspace: made.id,
    organization: made.organization,
    channel,
    editor,
    approver,
    contact,
    client: { name: person.name, email: person.email },
    tag,
  };
}

// The Editor submits the post the client will decide and one the grant never covers; the Approver passes only the first.
async function submitAndApprove(browser: Browser, world: World, first: string, outside: string) {
  const post = await asMember(browser, world.editor, async (editing) => {
    const id = await submitPost(editing, world, first);
    await submitPost(editing, world, outside);
    return id;
  });
  await asMember(browser, world.approver, (approving) => approveFirstStep(approving, world.workspace, first));
  return post;
}

// A mail scanner fetches the link without the fragment that holds the token, so the link stays unopened.
async function scan(browser: Browser, link: string): Promise<void> {
  const scanner = await browser.newContext({ storageState: EMPTY_STATE });
  try {
    expect((await scanner.request.get(link)).ok()).toBe(true);
    expect((await scanner.request.head(link)).ok()).toBe(true);
  } finally {
    await scanner.close();
  }
}

// The same link on another device finds the link already opened: the page says so and offers a new one.
async function otherDevice(browser: Browser, link: string): Promise<void> {
  const { context, page } = await clientPage(browser);
  await page.goto(link);
  await page.getByTestId("review-open").click();
  await expect(page.getByTestId("review-consumed")).toBeVisible();
  await expect(page.getByTestId("review-new-link")).toBeVisible();
  await context.close();
}

async function teamNote(request: APIRequestContext, world: World, post: string): Promise<string> {
  const read = await request.get(`/api/v1/workspaces/${world.workspace}/posts/${post}`);
  const version = ((await read.json()) as { data: { current_version_id: string } }).data.current_version_id;
  const body = `Team only note ${world.tag}`;
  const noted = await request.post(`/api/v1/workspaces/${world.workspace}/posts/${post}/comments`, {
    headers: WEB_CLIENT,
    data: { version_id: version, anchor: null, visibility: "team", body, suggestion: null },
  });
  expect(noted.status()).toBe(201);
  return body;
}

// The client's list shows the one post the grant covers; the client leaves a note (the team's is not shown), approves,
// takes it back inside the window, approves again, and the history lists the decision with its date. The pages are
// checked for accessibility on the way, with the organization's branding off.
async function firstDecision(
  page: Page,
  world: World,
  texts: { first: string; outside: string; team: string },
  approveAgain: () => Promise<void>,
) {
  const { first, outside, team } = texts;
  const cards = page.getByTestId("portal-card");
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText(first);
  await expect(cards.filter({ hasText: outside })).toHaveCount(0);
  await noViolations(page, "the list in English, unbranded");
  await cards.first().getByRole("link").click();
  await page.waitForURL(/\/portal\/r\//);
  const path = new URL(page.url()).pathname;
  const note = `Client note ${world.tag}`;
  await page.getByTestId("portal-comment-body").fill(note);
  await page.getByTestId("portal-comment-send").click();
  await expect(page.getByTestId("portal-comment").filter({ hasText: note })).toBeVisible();
  await expect(page.getByText(team)).toHaveCount(0);
  await noViolations(page, "a request in English, unbranded");
  await decide(page, world.client);
  await page.getByTestId("portal-undo").click();
  // The review starts again at its first step, so the client waits until the Approver has passed it once more.
  await expect(page.getByTestId("portal-undo")).toHaveCount(0);
  await expect(page.getByTestId("portal-approve")).toHaveCount(0);
  await approveAgain();
  await page.reload();
  await expect(page.getByTestId("portal-approve")).toBeVisible();
  await decide(page, world.client);
  await expect(page.getByTestId("portal-undo")).toBeVisible();
  await page.goto("/portal/decided");
  const row = page.getByTestId("portal-history-row").filter({ hasText: first });
  await expect(row.getByTestId("portal-history-decision")).toHaveAttribute("data-decision", "approve");
  await expect(row.getByTestId("portal-history-date")).toHaveText(SHORT_DATE);
  await noViolations(page, "the decided list in English, unbranded");
  await page.goto("/portal");
  await inLocale(page, "ar");
  await noViolations(page, "the list in Arabic, unbranded");
  await inLocale(page, "en");
  return path;
}

// The post is scheduled, three days out; the Editor changes its text and moves it to a few minutes from now.
async function changeText(browser: Browser, world: World, post: string, text: string): Promise<void> {
  await asMember(browser, world.editor, async (editing) => {
    // A scheduled post's page offers Schedule, Publish now and Unschedule, not Edit (that is for a post waiting for
    // approval), and each of the first two opens the composer, so the composer's own address is used.
    await editing.goto(`/w/${world.workspace}/posts/${post}/edit`);
    const base = editing.getByTestId("composer-base");
    await expect(base).toBeVisible();
    await base.fill(text);
    await expect(editing.getByTestId("save-indicator")).toHaveAttribute("data-state", "saved");
    await editing.getByTestId("schedule-when").fill(localWhen(PUBLISH_MARGIN_SECONDS));
    await editing.getByTestId("schedule-submit").click();
    const confirm = editing.getByTestId("approval-reset-note");
    const submitted = editing.getByTestId("approval-submitted");
    await confirm.or(submitted).first().waitFor();
    if (await confirm.isVisible()) await editing.getByTestId("schedule-submit").click();
    await expect(submitted).toBeVisible();
  });
}

// The client decides the new request through the second mail, with the organization's branding on this time, and the
// pages are checked again, the list in Arabic as well.
async function secondDecision(browser: Browser, world: World, link: string, text: string): Promise<void> {
  const { context, page } = await clientPage(browser);
  await openLink(page, link);
  await expect(page.getByTestId("portal-card")).toHaveCount(1);
  await expect(page.getByTestId("portal-card").first()).toContainText(text);
  await noViolations(page, "the list in English, branded");
  await inLocale(page, "ar");
  await noViolations(page, "the list in Arabic, branded");
  await inLocale(page, "en");
  await page.getByTestId("portal-card").first().getByRole("link").click();
  await noViolations(page, "a request in English, branded");
  await decide(page, world.client);
  await expect(page.getByTestId("portal-undo")).toBeVisible();
  await page.goto("/portal/decided");
  await noViolations(page, "the decided list in English, branded");
  await context.close();
}

// The real clock brings the due time: the simulator holds one copy of the text, and the ledger one published operation.
async function expectOnePublish(request: APIRequestContext, world: World, post: string, text: string) {
  await expect
    .poll(async () => (await seen()).mastodon.stored.filter((one) => one.text.includes(text)).length, {
      timeout: PUBLISH_MARGIN_SECONDS * 1000 + TICK_WAIT_MS,
    })
    .toBe(1);
  expect(await targetsOf(request, world.workspace, post)).toHaveLength(1);
  await expect
    .poll(async () => (await targetsOf(request, world.workspace, post))[0]?.operation?.state, {
      timeout: TICK_WAIT_MS,
    })
    .toBe("published");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The ledger holds one publish operation for the post, it is published, and the approval grant it was let through by
// was consumed by that very operation and never revoked.
function expectGrantConsumed(workspace: string, post: string): void {
  expect(workspace).toMatch(UUID);
  expect(post).toMatch(UUID);
  const rows = ledgerRows(`SELECT o.state, g.consumed_by_operation_id = o.id, g.revoked_at IS NULL
    FROM app.operations o
    JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
    JOIN app.approval_grants g ON g.workspace_id = o.workspace_id AND g.id = o.approval_grant_id
    WHERE o.workspace_id = '${workspace}' AND v.post_id = '${post}' AND o.kind = 'publish'`);
  expect(rows).toEqual([["published", "t", "t"]]);
}

interface AuditRow {
  readonly at: string;
  readonly id: string;
  readonly action: string;
  readonly resource_id: string;
  readonly request_id: string | null;
}

const ACTIONS = [
  "approval.requested",
  "approval.decided",
  "approval.undone",
  "portal.grant_issued",
  "portal.link_opened",
];

// Request 1 is the first request of the post the client decides, request 2 the post outside the grant, request 3 the one
// made when the text changed; link 1 and link 2 are the two links the Admin sent.
const EXPECTED_TRAIL = [
  "approval.requested request1",
  "approval.requested request2",
  "approval.decided request1",
  "portal.grant_issued link1",
  "portal.link_opened link1",
  "approval.decided request1",
  "approval.undone request1",
  "approval.decided request1",
  "approval.decided request1",
  "approval.requested request3",
  "approval.decided request3",
  "portal.grant_issued link2",
  "portal.link_opened link2",
  "approval.decided request3",
];

// The journey has a workspace of its own, so every row of these actions in it belongs to the journey. Each row is named
// by its action and by the order its request or link first appeared in.
async function auditTrail(request: APIRequestContext, workspace: string): Promise<AuditRow[]> {
  const rows: AuditRow[] = [];
  for (const action of ACTIONS) {
    const read = await request.get(`/api/v1/workspaces/${workspace}/audit-logs?action=${action}&limit=100`);
    rows.push(...((await read.json()) as { data: AuditRow[] }).data);
  }
  return rows.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

// The audit log lists exactly the steps of the journey, in order, each with the request it was made in; the rows come back
// so the days the journey wrote can be verified, whatever hour the run crossed midnight.
async function expectAuditOrder(request: APIRequestContext, workspace: string): Promise<AuditRow[]> {
  const rows = await auditTrail(request, workspace);
  const names = new Map<string, string>();
  const nameOf = (row: AuditRow) => {
    const kind = row.action.startsWith("portal.") ? "link" : "request";
    if (!names.has(row.resource_id)) {
      const count = [...names.values()].filter((name) => name.startsWith(kind)).length;
      names.set(row.resource_id, `${kind}${count + 1}`);
    }
    return names.get(row.resource_id);
  };
  expect(rows.map((row) => `${row.action} ${nameOf(row)}`)).toEqual(EXPECTED_TRAIL);
  for (const row of rows.filter((one) => one.action !== "portal.grant_issued")) {
    expect(row.request_id, `${row.action} carries a request id`).toBeTruthy();
  }
  return rows;
}

// The days are signed as the worker signs them, after the last write, and the log verifies against the signed head.
async function expectVerifiedLog(page: Page, workspace: string, days: readonly string[]): Promise<void> {
  closeAuditDays();
  await page.goto(`/w/${workspace}/settings/audit`);
  // The log above the verify panel grows when its rows arrive; a click before that lands where the button was.
  await expect(page.getByTestId("audit-row").first()).toBeVisible();
  await page.getByTestId("audit-verify-run").click();
  for (const day of new Set(days)) {
    await expect(page.locator(`[data-testid="audit-verify-day"][data-day="${day}"]`)).toHaveAttribute(
      "data-state",
      "verified",
    );
  }
}

// A person may make ten organizations and workspaces a day, and the founder has used them in the earlier specs, so the
// agency's owner is a person of its own: invited once into the founder's workspace to be able to sign up, then signed in.
async function agencyOwner(browser: Browser, founderPage: Page): Promise<Member> {
  const label = "review-agency";
  const invited = await founderClient(founderPage);
  const made = await createMember({ browser, inviter: founderPage, label, workspaces: [invited] });
  return signedIn(browser, { ...made, label });
}

test("a client approves through a magic link, a bound change re-requests, and the post publishes once with a full audit trail", async ({
  browser,
  page: founderPage,
}) => {
  test.setTimeout(JOURNEY_TIMEOUT_MS);
  const owner = await agencyOwner(browser, founderPage);
  const context = await browser.newContext({
    storageState: owner.session,
    extraHTTPHeaders: memberHeaders(owner.label),
  });
  try {
    await journey(browser, await context.newPage(), context.request);
  } finally {
    await context.close();
  }
});

async function journey(browser: Browser, page: Page, request: APIRequestContext): Promise<void> {
  await setPreferences(page, "en", "light");
  const world = await test.step("the agency, its people and the two-step policy", () =>
    setUp(page, browser, request));
  const first = `Client post one ${world.tag}`;
  const outside = `Client post outside the grant ${world.tag}`;
  const post = await test.step("the Editor submits and the Approver passes the first step", () =>
    submitAndApprove(browser, world, first, outside));
  const run = { world, post, first, outside, edited: `${first}, with the text changed` };
  const seenLink = await reviewAndDecide(browser, request, run);
  await changeAndDecideAgain(browser, request, run, seenLink);
  await test.step("the post is published once and its grant consumed", async () => {
    await expectOnePublish(request, world, post, run.edited);
    expectGrantConsumed(world.workspace, post);
  });
  await test.step("the audit log has exactly the journey's steps and verifies", async () => {
    const rows = await expectAuditOrder(request, world.workspace);
    const days = rows.map((row) => new Date(row.at).toISOString().slice(0, 10));
    expect(days.length, "the journey wrote audit rows").toBeGreaterThan(0);
    await expectVerifiedLog(page, world.workspace, days);
  });
}

interface Run {
  readonly world: World;
  readonly post: string;
  readonly first: string;
  readonly outside: string;
  readonly edited: string;
}
interface Opened {
  readonly link: string;
  readonly request: string;
  readonly reading: { context: BrowserContext; page: Page };
}

// The Admin sends the link, the client opens it, decides, takes the approval back and decides again.
async function reviewAndDecide(browser: Browser, request: APIRequestContext, run: Run): Promise<Opened> {
  const { world, post, first, outside } = run;
  // The step is the client's now. Nothing is sent until the Admin sends the link, and the link is the mail's.
  const link = await test.step("the Admin sends the link; a scanner leaves it unopened", async () => {
    const grant = await issueGrant(request, world.workspace, world.contact);
    const sent = await waitForLink({ to: world.client.email, path: "/review" });
    await scan(browser, sent);
    expect(await openedOn(request, world.workspace, grant)).toBeNull();
    return { sent, grant };
  });
  const team = await teamNote(request, world, post);

  const reading = await clientPage(browser);
  const firstRequest =
    await test.step("the client opens the link, decides, takes it back and decides again", async () => {
      await openLink(reading.page, link.sent);
      expect(await openedOn(request, world.workspace, link.grant)).not.toBeNull();
      await otherDevice(browser, link.sent);
      return firstDecision(reading.page, world, { first, outside, team }, () =>
        asMember(browser, world.approver, (approving) => approveFirstStep(approving, world.workspace, first)),
      );
    });
  return { link: link.sent, request: firstRequest, reading };
}

// The Editor changes the text and the due time, the Approver passes it again, and the client decides the second request.
async function changeAndDecideAgain(
  browser: Browser,
  request: APIRequestContext,
  run: Run,
  opened: Opened,
): Promise<void> {
  const { world, post, edited } = run;
  const { reading, link } = opened;
  await test.step("the Editor changes the text and the due time; the client can no longer decide the old request", async () => {
    await changeText(browser, world, post, edited);
    // The client's approval ended the old request and the change made a newer one, so the old page is history: it says
    // the review was reset and offers neither the undo nor a decision.
    await reading.page.goto(opened.request);
    await expect(reading.page.getByRole("heading", { level: 1 })).toBeVisible();
    await test.info().attach("the client's old request after the change", {
      body: await reading.page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    await expect(reading.page.getByTestId("portal-reset-note")).toBeVisible();
    await expect(reading.page.getByTestId("portal-undo")).toHaveCount(0);
    await expect(reading.page.getByTestId("portal-approve")).toHaveCount(0);
    await asMember(browser, world.approver, (approving) =>
      approveFirstStep(approving, world.workspace, edited),
    );
  });

  // The Admin sends the link again; the second mail has a link of its own.
  const next = await test.step("the Admin sends a second link", async () => {
    await issueGrant(request, world.workspace, world.contact);
    const found = await waitForLink({ to: world.client.email, path: "/review", skip: [link] });
    expect(found).not.toBe(link);
    await reading.context.close();
    return found;
  });
  await test.step("the client decides the new request, branded", async () => {
    await setBranding(request, world.organization, BRANDED);
    await secondDecision(browser, world, next, edited);
  });
}

// The one step of this policy is the client's, so nobody marked is needed for the ask to reach them.
async function saveClientPolicy(page: Page, workspace: string, contact: string): Promise<void> {
  await page.goto(`/w/${workspace}/settings/approval-policy`);
  await page.getByTestId("approval-start").click();
  await page.getByTestId("approval-step-edit").click();
  await page.getByTestId("approval-kind-portal").click();
  await page.locator(`[data-testid="approval-contact"][data-contact="${contact}"]`).click();
  await page.getByTestId("approval-step-save").click();
  await page.getByTestId("approval-save").click();
  await expect(page.getByTestId("approval-saved")).toBeVisible();
}

async function addClient(request: APIRequestContext, workspace: string, label: string) {
  const person = newAccount(`${label}-client`);
  const added = await request.post(`/api/v1/workspaces/${workspace}/portal/contacts`, {
    headers: WEB_CLIENT,
    data: { email: person.email, display_name: person.name, locale: "en" },
  });
  expect(added.status()).toBe(201);
  const id = ((await added.json()) as { data: { id: string } }).data.id;
  return { id, who: { name: person.name, email: person.email } };
}

async function postStatus(request: APIRequestContext, workspace: string, post: string): Promise<string> {
  const read = await request.get(`/api/v1/workspaces/${workspace}/posts/${post}`);
  return ((await read.json()) as { data: { status: string } }).data.status;
}

async function sendForApproval(
  page: Page,
  made: { workspace: string; channel: string; text: string },
): Promise<string> {
  await page.goto(`/w/${made.workspace}/posts/new`);
  await pickerRow(page, made.channel).click();
  await page.getByTestId("composer-base").fill(made.text);
  await page.getByTestId("schedule-when").fill(localWhen(3 * 24 * 60 * 60));
  await page.getByTestId("approval-ask").click();
  await expect(page.getByTestId("approval-reviewers")).toContainText("The client");
  await page.getByTestId("schedule-submit").click();
  await expect(page.getByTestId("approval-submitted")).toBeVisible();
  await page.getByTestId("schedule-open").click();
  await page.waitForURL(/\/posts\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname.split("/").at(-1) ?? "";
}

// A post the client approved in the portal; their page stays open on it.
async function sendAndApprove(browser: Browser, page: Page, request: APIRequestContext, label: string) {
  await setPreferences(page, "en", "light");
  const tag = (await loadFounder()).account.tag;
  const made = await ownClient(page, `${label} client ${tag}`);
  const channel = await CONNECTORS.mastodon(page, made.id);
  const client = await addClient(request, made.id, label);
  await saveClientPolicy(page, made.id, client.id);
  const text = `Sent to the client by ${label} ${tag}`;
  const post = await sendForApproval(page, { workspace: made.id, channel, text });
  expect(await postStatus(request, made.id, post)).toBe("in_review");
  await issueGrant(request, made.id, client.id);
  const link = await waitForLink({ to: client.who.email, path: "/review" });
  const reading = await clientPage(browser);
  await openLink(reading.page, link);
  await reading.page.getByTestId("portal-card").first().getByRole("link").click();
  await decide(reading.page, client.who);
  await expect(reading.page.getByTestId("portal-undo")).toBeVisible();
  await expect.poll(() => postStatus(request, made.id, post), { timeout: TICK_WAIT_MS }).toBe("scheduled");
  return { workspace: made.id, post, reading };
}

// An Owner of their own, invited into the founder's workspace, works in the context the run is given.
async function asNewOwner(
  browser: Browser,
  founderPage: Page,
  label: string,
  run: (page: Page, request: APIRequestContext) => Promise<void>,
): Promise<void> {
  const invited = await founderClient(founderPage);
  const person = await createMember({ browser, inviter: founderPage, label, workspaces: [invited] });
  const owner = await signedIn(browser, { ...person, label });
  const context = await browser.newContext({
    storageState: owner.session,
    extraHTTPHeaders: memberHeaders(owner.label),
  });
  try {
    await run(await context.newPage(), context.request);
  } finally {
    await context.close();
  }
}

test("the Owner sends a post to the client, who approves it in the portal, and it is scheduled", async ({
  browser,
  page: founderPage,
}) => {
  test.setTimeout(JOURNEY_TIMEOUT_MS);
  await asNewOwner(browser, founderPage, "ask-agency", async (page, request) => {
    const { reading } = await sendAndApprove(browser, page, request, "ask");
    await reading.context.close();
  });
});

const PHONE = { width: 390, height: 844 };

async function holdInBothLanguages(client: Page): Promise<void> {
  await client.setViewportSize(PHONE);
  await client.reload();
  await inLocale(client, "en");
  await client.getByTestId("portal-hold").click();
  await expect(client.getByRole("dialog")).toBeVisible();
  await noViolations(client, "the hold dialog in English");
  await client.getByTestId("portal-hold-confirm").click();
  // Without a note nothing is held and the dialog stays.
  await expect(client.getByRole("dialog")).toBeVisible();
  await client.keyboard.press("Escape");
  await inLocale(client, "ar");
  await client.getByTestId("portal-hold").click();
  await client.getByTestId("portal-hold-note").fill("The date on the poster changed");
  await client.getByTestId("portal-hold-confirm").click();
  await expect(client.getByTestId("portal-hold-answer")).toContainText("موقوف");
  await expect(client.getByTestId("portal-hold")).toHaveCount(0);
  await noViolations(client, "a held request in Arabic");
}

async function releaseInBothLanguages(page: Page, workspace: string, post: string): Promise<void> {
  await page.setViewportSize(PHONE);
  const held = page.locator('[data-testid="target-hold"][data-reason="held_client"]');
  for (const locale of ["ar", "en"] as const) {
    await setPreferences(page, locale, "light");
    await page.goto(`/w/${workspace}/posts/${post}`);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(held).toBeVisible();
    await noViolations(page, `a held post in ${locale}`);
  }
  await page.getByTestId("action-release").click();
  await expect(held).toHaveCount(0);
  await expect(page.getByTestId("action-release")).toHaveCount(0);
}

test("a client holds an approved post and a member releases it (ar, en, 390 px)", async ({
  browser,
  page: founderPage,
}) => {
  test.setTimeout(JOURNEY_TIMEOUT_MS);
  await asNewOwner(browser, founderPage, "hold-agency", async (page, request) => {
    const { workspace, post, reading } = await sendAndApprove(browser, page, request, "hold");
    await test.step("the client puts the approved post on hold", () => holdInBothLanguages(reading.page));
    await reading.context.close();
    await test.step("a member sees why it waits and releases it", () =>
      releaseInBothLanguages(page, workspace, post));
    expect(await postStatus(request, workspace, post)).toBe("scheduled");
  });
});
