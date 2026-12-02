import { expect, test } from "@playwright/test";
import { setPreferences } from "../support/screens";

const PUT = "/api/v1/admin/social-providers/google";

test("the sign-in page offers a provider only after the operator saves its credentials, in English and Arabic, and offers none after they are removed", async ({
  page,
  browser,
}) => {
  const offered = async (locale: "en" | "ar") => {
    const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const visitor = await guest.newPage();
    await setPreferences(visitor, locale, "light");
    await visitor.goto("/sign-in");
    await expect(visitor.locator("html")).toHaveAttribute("lang", locale);
    await expect(visitor.getByTestId("sign-in-submit")).toBeVisible();
    // The list is read after the form shows, so wait for the network to settle before counting buttons.
    await visitor.waitForLoadState("networkidle");
    const count = await visitor.getByTestId("social-google").count();
    const other = await visitor.getByTestId("social-github").count();
    await guest.close();
    return { count, other };
  };

  try {
    expect(await offered("en")).toEqual({ count: 0, other: 0 });

    await page.goto("/admin/providers");
    await page.getByTestId("social-client-id-google").fill("e2e-google-client-id");
    await page.getByTestId("social-client-secret-google").fill("e2e-google-secret-value");
    await page.getByTestId("social-save-google").click();
    await expect(page.getByTestId("social-state-google")).toContainText(/^Set\./);
    // The secret is never put back on the page.
    await expect(page.getByTestId("social-client-secret-google")).toHaveValue("");

    expect(await offered("en")).toEqual({ count: 1, other: 0 });
    expect(await offered("ar")).toEqual({ count: 1, other: 0 });
  } finally {
    // A failed run leaves no credentials on the instance for the specs after it.
    const status = await page.evaluate(async (path) => {
      const answer = await fetch(path, {
        method: "PUT",
        headers: { "content-type": "application/json", "X-Shoutory-Client": "web" },
        body: JSON.stringify({}),
      });
      return answer.status;
    }, PUT);
    expect(status, "the credentials are cleared").toBe(200);
  }
  expect(await offered("en")).toEqual({ count: 0, other: 0 });
});
