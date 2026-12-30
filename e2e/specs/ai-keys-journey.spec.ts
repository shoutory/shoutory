import { expect, type Locator, type Page, test } from "@playwright/test";
import { AI_HOST } from "../fixtures/simulators-plan";
import { type Founder, loadFounder } from "../support/journey";
import { axeViolations } from "../support/quality";
import { founderContext, setPreferences } from "../support/screens";
import { answerStepUpIfAsked } from "../support/step-up";

// The founder, who is the organization's owner, adds a model server, then adds, tests and revokes a key for it in the
// workspace, by keyboard where UX 3.15 asks for it. The key is made up and is never shown again after the save. The
// spec removes what it made, so no later screen changes.

const SERVER = `https://${AI_HOST}/v1`;

async function addServer(page: Page, organization: string, founder: Founder): Promise<void> {
  await page.goto(`/o/${organization}/ai-keys`);
  await page.getByTestId("ai-server-add").click();
  await page.getByTestId("ai-server-url").fill(SERVER);
  await page.getByTestId("ai-server-save").click();
  // A code is spent only when the server asks: the journeys after this one need the codes of the same half minute.
  const row = page.getByTestId("ai-server-row");
  await answerStepUpIfAsked(page, founder.secret, () => row.isVisible());
  await expect(row).toContainText(SERVER);
}

// The verdict is read from the answer as well as seen: the words of it are the catalog's.
async function testedOk(page: Page, control: Locator): Promise<void> {
  const answered = page.waitForResponse((response) => response.url().endsWith("/ai/keys/test"));
  await control.press("Enter");
  expect(await (await answered).json()).toMatchObject({ data: { verdict: "ok" } });
}

async function saveTestedKey(page: Page, key: string, label: string): Promise<void> {
  await page.getByTestId("ai-key-add").press("Enter");
  await page.getByTestId("ai-key-provider").click();
  await page.locator('[data-testid^="ai-key-provider-"]').filter({ hasText: AI_HOST }).click();
  await page.getByTestId("ai-key-label").fill(label);
  await page.getByTestId("ai-key-secret").fill(key);
  await testedOk(page, page.getByTestId("ai-key-dialog-test"));
  await expect(page.getByTestId("ai-key-verdict")).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);
  await page.getByTestId("ai-key-save").press("Enter");
  await expect(page.getByTestId("ai-key-secret")).toHaveCount(0);
}

// Neither the page, nor what the browser keeps, nor the list the server answers holds the key.
async function expectNowhere(page: Page, workspace: string, key: string): Promise<void> {
  expect(await page.content()).not.toContain(key);
  expect(page.url()).not.toContain(key);
  const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
  expect(kept).not.toContain(key);
  const listed = await page.request.get(`/api/v1/workspaces/${workspace}/ai/keys`);
  expect(listed.ok()).toBe(true);
  expect(await listed.text()).not.toContain(key);
}

async function removeServer(page: Page, organization: string): Promise<void> {
  await page.goto(`/o/${organization}/ai-keys`);
  await page.getByTestId("ai-server-remove").click();
  await page.getByTestId("confirm-run").click();
  await expect(page.getByTestId("ai-server-row")).toHaveCount(0);
}

test("an admin saves, tests and revokes a key, and the key is never shown again", async ({ page }) => {
  const founder = await loadFounder();
  const workspace = founder.workspace.id;
  const key = `e2e-made-up-ai-key-${founder.account.tag}`;
  await setPreferences(page, "en", "light");
  await page.goto(`/w/${workspace}/settings/agents`);
  const { organization } = await founderContext(page, workspace, "");
  await addServer(page, organization, founder);

  await page.goto(`/w/${workspace}/settings/agents`);
  await saveTestedKey(page, key, `E2E ${founder.account.tag}`);
  const row = page.getByTestId("ai-key-row");
  await expect(row).toContainText(`…${key.slice(-4)}`);
  await expect(row).toContainText(founder.account.name);
  await expectNowhere(page, workspace, key);

  await page.reload();
  await expect(row).toContainText(`…${key.slice(-4)}`);
  await expectNowhere(page, workspace, key);
  await testedOk(page, row.getByTestId("ai-key-test"));

  await row.getByTestId("ai-key-revoke").press("Enter");
  await page.getByTestId("confirm-run").press("Enter");
  await expect(row.getByTestId("ai-key-test")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("ai-key-add")).toBeVisible();
  await expect(row).toHaveCount(0);

  await removeServer(page, organization);
});
