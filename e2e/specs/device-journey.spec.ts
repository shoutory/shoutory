import { type APIRequestContext, test as base, expect, type Page } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { setPreferences } from "../support/screens";
import { APP_ORIGIN } from "../support/stack";
import { nextTotp } from "../support/totp";

// The command line login in a browser, against the real server: a code asked for as a terminal asks, typed by a person,
// approved or denied, and the token the terminal then receives.
const CLIENT = "shoutory-cli";
const RESOURCE = `${APP_ORIGIN}/api/v1`;
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };

// The terminal is not the browser: it has none of the person's cookies.
const test = base.extend<{ terminal: APIRequestContext }>({
  terminal: async ({ playwright }, use) => {
    const terminal = await playwright.request.newContext({
      baseURL: APP_ORIGIN,
      ignoreHTTPSErrors: true,
      storageState: { cookies: [], origins: [] },
    });
    await use(terminal);
    await terminal.dispose();
  },
});

test.describe.configure({ mode: "serial" });

// A grant left behind would show up in every later spec that looks at the connected apps.
test.afterEach(async ({ page }) => {
  const answer = await page.request.delete(`/api/me/connected-apps/clients/${CLIENT}`, {
    headers: WEB_CLIENT,
  });
  expect([204, 401, 404]).toContain(answer.status());
});

async function askForCode(terminal: APIRequestContext): Promise<{ device_code: string; user_code: string }> {
  const answer = await terminal.post("/api/auth/device/code", {
    form: { client_id: CLIENT, scope: "posts:read offline_access", resource: RESOURCE },
  });
  expect(answer.ok()).toBe(true);
  return (await answer.json()) as { device_code: string; user_code: string };
}

const poll = (terminal: APIRequestContext, deviceCode: string) =>
  terminal.post("/api/auth/oauth2/token", {
    form: {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: CLIENT,
      resource: RESOURCE,
    },
  });

async function enter(page: Page, code: string): Promise<void> {
  await page.getByTestId("device-code").fill(code);
  await page.getByTestId("device-continue").click();
}

// The founder reaches several workspaces in some shards and one in others, where it is already chosen.
async function chooseWorkspace(page: Page, workspace: string): Promise<void> {
  const box = page.getByTestId(`device-workspace-${workspace}`);
  if ((await box.count()) > 0) await box.click();
}

test("K-09 shows who asks, approves the chosen workspace and the access can be removed", async ({
  page,
  terminal,
}) => {
  await setPreferences(page, "en", "light");
  const { workspace } = await loadFounder();
  const asked = await askForCode(terminal);
  await page.goto("/device");
  await enter(page, asked.user_code.toLowerCase());
  await expect(page.locator("h1")).toHaveText("An app is asking to use your account");
  await expect(page.getByTestId("device-scopes")).toContainText("Read posts");
  await expect(page.getByTestId("device-warning")).toContainText("Never approve a code someone sent you");
  await chooseWorkspace(page, workspace.id);
  await page.getByTestId("device-approve").click();
  await expect(page.getByTestId("device-done")).toContainText("Return to your terminal");
  const token = (await (await poll(terminal, asked.device_code)).json()) as { access_token: string };
  const me = await terminal.get("/api/v1/me", {
    headers: { authorization: `Bearer ${token.access_token}` },
  });
  expect(me.status()).toBe(200);
  expect(await me.text()).toContain(workspace.id);

  await page.goto("/account/connected-apps");
  // One workspace was chosen, so the person has one connection to revoke and no button for the whole app.
  const app = page.locator(`[data-testid="app-group"][data-client="${CLIENT}"]`);
  await app.first().locator('[data-testid^="grant-revoke-"]').click();
  await page.getByTestId("confirm-run").click();
  await expect(app).toHaveCount(0);
});

test("K-09 denies, and the terminal is told so", async ({ page, terminal }) => {
  await setPreferences(page, "en", "light");
  const asked = await askForCode(terminal);
  await page.goto("/device");
  await enter(page, asked.user_code);
  await page.getByTestId("device-deny").click();
  await expect(page.getByTestId("device-done")).toContainText("Nothing was shared");
  expect(await (await poll(terminal, asked.device_code)).text()).toContain("access_denied");
});

for (const [locale, words] of [
  ["en", "This code cannot be used"],
  ["ar", "لا يمكن استخدام هذا الرمز"],
] as const) {
  test(`K-09 says in ${locale} that an unknown code cannot be used`, async ({ page }) => {
    await setPreferences(page, locale, "light");
    await page.goto("/device");
    await enter(page, "BCDF-GHJK");
    await expect(page.getByRole("alert")).toContainText(words);
    await expect(page.getByTestId("device-approve")).toHaveCount(0);
  });
}

test.describe("signed out", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("K-09 asks to sign in and comes back to the code", async ({ page }) => {
    const { account, secret } = await loadFounder();
    await page.goto("/device");
    await page.waitForURL(/\/sign-in\?return-to=%2Fdevice/);
    await page.getByTestId("sign-in-email").fill(account.email);
    await page.getByTestId("sign-in-password").fill(account.password);
    await page.getByTestId("sign-in-submit").click();
    await page.getByTestId("mfa-code").fill(await nextTotp(secret));
    await page.getByTestId("mfa-submit").click();
    await expect(page.getByTestId("device-code")).toBeVisible();
  });
});
