import { expect, type Page, type Request, test } from "@playwright/test";
import { setPreferences } from "../support/screens";

// The consent screen and the connected apps screen in a browser. The app's own name and scopes come from fixed answers
// (no client is registered in the stack), while the empty list of connected apps is read from the real server, so the
// route, its definer and the screen meet once on the production image.
test.describe.configure({ mode: "serial" });

const SIGNED = "client_id=e2e-app&scope=posts%3Aread+posts%3Acreate&sig=e2e";
const CALLBACK = "https://client.example.test/callback?error=access_denied";
const DISPLAY = {
  client_id: "e2e-app",
  name: "Claude Desktop",
  publisher_host: "claude.example.test",
  redirect_host: "client.example.test",
  redirect_local: false,
  verified: false,
  scopes: ["posts:read", "posts:create"],
  reached: [],
};

async function stubConsent(page: Page, display: Record<string, unknown> = DISPLAY): Promise<Request[]> {
  const posts: Request[] = [];
  await page.route("**/api/oauth/client-display*", (route) => route.fulfill({ json: { data: display } }));
  await page.route("**/api/auth/oauth2/consent", (route) => {
    posts.push(route.request());
    return route.fulfill({ json: { url: CALLBACK } });
  });
  await page.route("https://client.example.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>app</title>" }),
  );
  return posts;
}

test("K-04 names the app, labels it not verified and Deny leaves the app with nothing", async ({ page }) => {
  await setPreferences(page, "en", "light");
  const posts = await stubConsent(page);
  await page.goto(`/oauth/consent?${SIGNED}`);
  await expect(page.locator("h1")).toContainText("Claude Desktop");
  await expect(page.getByTestId("consent-unverified")).toBeVisible();
  await expect(page.getByTestId("consent-scopes")).toContainText("Create posts");
  await page.getByTestId("consent-deny").click();
  await page.waitForURL(CALLBACK);
  expect(posts).toHaveLength(1);
  expect(posts[0]?.postDataJSON()).toEqual({ accept: false, oauth_query: SIGNED });
});

for (const [locale, words] of [
  ["en", ["Published by docs.example.test", "It sends you back to client.example.test", "Not verified"]],
  ["ar", ["نشره docs.example.test", "يعيدك إلى client.example.test", "غير موثَّق"]],
] as const) {
  test(`K-04 shows the document host, the callback host and the not verified label in ${locale}`, async ({
    page,
  }) => {
    await setPreferences(page, locale, "light");
    await stubConsent(page, { ...DISPLAY, publisher_host: "docs.example.test" });
    await page.goto(`/oauth/consent?${SIGNED}`);
    const text = (await page.getByTestId("consent-publisher").textContent()) ?? "";
    for (const word of words) expect(text).toContain(word);
  });

  test(`K-04 says in ${locale} that an app on a loopback callback runs on the person's own computer`, async ({
    page,
  }) => {
    await setPreferences(page, locale, "light");
    const loopback = { publisher_host: null, redirect_host: "127.0.0.1", redirect_local: true };
    await stubConsent(page, { ...DISPLAY, ...loopback });
    await page.goto(`/oauth/consent?${SIGNED}`);
    await expect(page.getByTestId("consent-callback")).toContainText(
      locale === "en" ? "runs on your own computer" : "يعمل على جهازك",
    );
    await expect(page.getByTestId("consent-unverified")).toBeVisible();
  });
}

test("K-04 reads right to left in Arabic with Allow and Deny side by side", async ({ page }) => {
  await setPreferences(page, "ar", "light");
  await stubConsent(page);
  await page.goto(`/oauth/consent?${SIGNED}`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  const allow = await page.getByTestId("consent-allow").boundingBox();
  const deny = await page.getByTestId("consent-deny").boundingBox();
  expect(allow?.height).toBe(deny?.height);
  expect(allow?.width).toBe(deny?.width);
});

test("K-04 explains a request that cannot be used, with no buttons", async ({ page }) => {
  await setPreferences(page, "en", "light");
  await page.goto("/oauth/consent?client_id=e2e-app");
  await expect(page.locator("h1")).toHaveText("This request cannot be used");
  await expect(page.getByTestId("consent-allow")).toHaveCount(0);
  await expect(page.getByTestId("consent-deny")).toHaveCount(0);
});

test("K-03 says no apps are connected, read from the real server", async ({ page }) => {
  await setPreferences(page, "en", "light");
  await page.goto("/account/connected-apps");
  await expect(page.locator("h1")).toHaveText("Connected apps");
  await expect(page.getByText("No apps are connected")).toBeVisible();
});

test("K-03 lists a grant per workspace, shows the impact first and revokes one, then the app", async ({
  page,
}) => {
  await setPreferences(page, "en", "light");
  const grant = (id: string, workspace: string) => ({
    id,
    workspace_id: `ws-${id}`,
    workspace_name: workspace,
    user_id: "u1",
    user_name: "Founder",
    scopes: ["posts:read"],
    granted_at: "2026-12-01T10:00:00.000Z",
    last_used_at: null,
  });
  let grants = [grant("g1", "Acme Page"), grant("g2", "Acme Blog"), grant("g3", "Acme Shop")];
  const deleted: string[] = [];
  await page.route("**/api/me/connected-apps**", (route) => {
    const request = route.request();
    if (request.method() === "DELETE") {
      const { pathname } = new URL(request.url());
      deleted.push(pathname);
      grants = pathname.includes("/clients/") ? [] : grants.slice(1);
      return route.fulfill({ json: { data: null } });
    }
    const wanted = new URL(request.url()).searchParams.get("scope") === "mine";
    const data = wanted && grants.length > 0 ? [{ ...DISPLAY, name: "Claude Desktop", grants }] : [];
    return route.fulfill({ json: { data, meta: { next_cursor: null } } });
  });
  await page.goto("/account/connected-apps");
  await expect(page.getByTestId("grant-row")).toHaveCount(3);
  await page.getByTestId("grant-revoke-g1").click();
  await expect(page.getByRole("dialog")).toContainText("can no longer use Acme Page");
  expect(deleted).toEqual([]);
  await page.getByTestId("confirm-run").click();
  await expect(page.getByTestId("grant-row")).toHaveCount(2);
  await page.getByTestId("app-revoke-e2e-app").click();
  await expect(page.getByRole("dialog")).toContainText("loses access to 2 workspaces");
  await page.getByTestId("confirm-run").click();
  await expect(page.getByText("No apps are connected")).toBeVisible();
  expect(deleted).toEqual(["/api/me/connected-apps/grants/g1", "/api/me/connected-apps/clients/e2e-app"]);
});

test.describe("K-03 when the list cannot be read", () => {
  for (const [name, status, code] of [
    ["the server fails", 500, "server_error"],
    ["the person may not see it", 403, "forbidden"],
  ] as const) {
    test(`says so in an alert when ${name}`, async ({ page }) => {
      await setPreferences(page, "en", "light");
      await page.route("**/api/me/connected-apps**", (route) =>
        route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify({ error: { code, message: "x", requestId: "r" } }),
        }),
      );
      await page.goto("/account/connected-apps");
      await expect(page.getByRole("alert").first()).toBeVisible();
      await expect(page.getByTestId("grant-row")).toHaveCount(0);
    });
  }
});
