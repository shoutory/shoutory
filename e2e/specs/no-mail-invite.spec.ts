import { type Browser, expect, type Page, test } from "@playwright/test";
import { createAdmin, createOrganization, newAccount, signIn, workspaceIdOf } from "../support/journey";
import { CONNECTORS, localWhen, pickerRow } from "../support/publishing";
import { LOCALES, setPreferences } from "../support/screens";
import { APP_ORIGIN } from "../support/stack";

const PHONE = { width: 390, height: 844 };
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const POST = "A post the client approves from a copied link";

interface Person {
  readonly name: string;
  readonly email: string;
}

// A client contact and a policy whose one step is that client.
async function clientStep(page: Page, workspace: string, client: Person): Promise<void> {
  const added = await page.request.post(`/api/v1/workspaces/${workspace}/portal/contacts`, {
    headers: WEB_CLIENT,
    data: { email: client.email, display_name: client.name, locale: "en" },
  });
  expect(added.status()).toBe(201);
  const contact = ((await added.json()) as { data: { id: string } }).data.id;
  const saved = await page.request.put(`/api/v1/workspaces/${workspace}/approval-policy`, {
    headers: WEB_CLIENT,
    data: {
      expected_version: null,
      deletes_need_approval: true,
      covered_origins: null,
      steps: [{ kind: "portal", min_approvals: 1, contact_ids: [contact] }],
    },
  });
  expect(saved.status()).toBe(200);
}

// The Owner's posts never wait unless the Owner asks.
async function askForApproval(page: Page, workspace: string, channel: string): Promise<void> {
  await page.goto(`/w/${workspace}/posts/new`);
  await pickerRow(page, channel).click();
  await page.getByTestId("composer-base").fill(POST);
  await page.getByTestId("schedule-when").fill(localWhen(3 * 24 * 60 * 60));
  await page.getByTestId("approval-ask").click();
  await page.getByTestId("schedule-submit").click();
  await expect(page.getByTestId("approval-submitted")).toBeVisible();
}

async function copiedLink(page: Page, workspace: string): Promise<string> {
  await page.goto(`/w/${workspace}/settings/share-links`);
  const copying = page.getByRole("switch");
  await copying.press("Space");
  await expect(copying).toBeChecked();
  await page.getByTestId("contact-show-link").click();
  await page.getByTestId("handed-make").click();
  const field = page.getByRole("dialog").getByRole("textbox");
  await expect(field).toHaveValue(/\/review#/);
  return field.inputValue();
}

async function approveFrom(browser: Browser, link: string, client: Person): Promise<void> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, viewport: PHONE });
  const page = await context.newPage();
  await setPreferences(page, "en", "light");
  await page.goto(link);
  await page.getByTestId("review-open").click();
  await page.getByTestId("review-go").click();
  await page.getByTestId("portal-card").filter({ hasText: POST }).getByRole("link").click();
  await page.getByTestId("portal-approve").click();
  await page.getByTestId("identity-name").fill(client.name);
  await page.getByTestId("identity-email").fill(client.email);
  await page.getByTestId("identity-confirm").click();
  await expect(page.getByTestId("portal-undo")).toBeVisible();
  await context.close();
}

test("with no mail an invited person opens the link and lands in the workspace, in Arabic and in English at 390 px", async ({
  page,
  browser,
}) => {
  test.setTimeout(3 * 60_000);
  const founder = newAccount("founder");
  await createAdmin(page, founder);
  await signIn(page, founder);
  const workspace = await createOrganization(page, {
    organization: `Agency ${founder.tag}`,
    workspace: `Client ${founder.tag}`,
  });
  const members = `/w/${workspaceIdOf(page.url())}/settings/members`;

  for (const locale of LOCALES) {
    const member = newAccount(`member-${locale}`);
    await page.goto(members);
    await page.getByTestId("invite-open").click();
    await page.getByTestId("invite-email").fill(member.email);
    await page.getByTestId("invite-submit").click();
    // The dialog's one field holds the link, which the inviter sends on themselves.
    const field = page.getByRole("dialog").getByRole("textbox");
    await expect(field).toHaveValue(/\/invite#/);
    const link = await field.inputValue();

    const guest = await browser.newContext({
      storageState: { cookies: [], origins: [] },
      viewport: PHONE,
    });
    const guestPage = await guest.newPage();
    await setPreferences(guestPage, locale, "light");
    await guestPage.goto(link);
    await expect(guestPage.locator("html")).toHaveAttribute("lang", locale);
    await guestPage.getByTestId("invite-join-name").fill(member.name);
    await guestPage.getByTestId("invite-join-password").fill(member.password);
    await guestPage.getByTestId("invite-join").click();
    await expect(guestPage.getByTestId("workspace-name")).toHaveText(workspace.name);
    await guest.close();
  }

  // The client's approval needs no mail either: the Owner copies the link and hands it over.
  const id = workspaceIdOf(page.url());
  const channel = await CONNECTORS.mastodon(page, id);
  const client = newAccount("client");
  await clientStep(page, id, client);
  await askForApproval(page, id, channel);
  await approveFrom(browser, await copiedLink(page, id), client);
});
