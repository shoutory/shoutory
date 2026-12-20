import { createHash, randomUUID } from "node:crypto";
import { type APIRequestContext, expect, test } from "@playwright/test";
import { BRANDING_SENDER_DOMAIN, founderClient } from "../support/journey";
import { expectNoPolicyViolation } from "../support/screens";
import { APP_ORIGIN } from "../support/stack";

const PRIMARY = "#0b5fd1";
const ON_PRIMARY = "#ffffff";
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

// The preview sets its colour tokens one by one on the style object, which the page's policy (`style-src 'self'`)
// allows; a style attribute written as text would be refused and the preview would stay in the default colours.
test("O-08 preview shows the portal in Arabic with the brand tokens", async ({ page }) => {
  const { organization } = await founderClient(page);
  await page.goto(`/o/${organization}/branding`);

  await page.getByTestId("branding-name").fill("Agency Sample");
  await page.getByTestId("branding-light_primary").fill(PRIMARY);
  await page.getByTestId("branding-light_on_primary").fill(ON_PRIMARY);
  await page.getByTestId("branding-dark_primary").fill("#9ec1ff");
  await page.getByTestId("branding-dark_on_primary").fill("#000000");
  await page.getByTestId("branding-preview-ar").click();

  const preview = page.getByTestId("branding-preview");
  await expect(preview).toHaveAttribute("dir", "rtl");
  await expect(preview).toHaveAttribute("lang", "ar");
  await expect(preview).toContainText("Agency Sample");
  const background = await preview
    .locator(".bg-primary")
    .first()
    .evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(background).toBe("rgb(11, 95, 209)");
  await expectNoPolicyViolation(page);
});

async function uploadLogo(request: APIRequestContext, workspace: string): Promise<void> {
  const base = `/api/v1/workspaces/${workspace}/media`;
  const registered = await request.post(base, {
    headers: { ...WEB_CLIENT, "idempotency-key": randomUUID() },
    data: {
      file_name: "agency-logo.png",
      mime: "image/png",
      byte_size: PNG.length,
      sha256: createHash("sha256").update(PNG).digest("hex"),
    },
  });
  expect(registered.status()).toBe(201);
  const media = ((await registered.json()) as { data: { id: string } }).data.id;
  const stored = await request.put(`${base}/${media}/original`, {
    headers: { ...WEB_CLIENT, "content-type": "application/octet-stream" },
    data: PNG,
  });
  expect(stored.ok()).toBe(true);
  const completed = await request.post(`${base}/${media}/complete`, {
    headers: { ...WEB_CLIENT, "idempotency-key": randomUUID() },
  });
  expect(completed.ok()).toBe(true);
  // The library lists its rows once, so the logo must be ready, with its stripped copy, before the dialog opens.
  await expect
    .poll(
      async () => {
        const read = await request.get(`${base}/${media}`);
        const data = ((await read.json()) as { data: { state: string; derivatives: Record<string, string> } })
          .data;
        return `${data.state} ${data.derivatives.stripped ?? "none"}`;
      },
      { timeout: 20_000, intervals: [500, 1_000] },
    )
    .toBe("ready ready");
}

// Journey: an Admin uploads a logo, saves the branding with a sender, checks the sender (the stack's DNS answers nothing,
// so the missing records are named), and a client who opens a calendar link sees the logo and the colours under the real
// policy.
test("O-08 save, sender check and the brand on a client's share page", async ({ page, request, browser }) => {
  const { id: workspace, organization } = await founderClient(page);
  await uploadLogo(request, workspace);

  await page.goto(`/o/${organization}/branding`);
  await page.getByTestId("branding-name").fill("Agency Sample");
  await page.getByTestId("branding-light_primary").fill(PRIMARY);
  await page.getByTestId("branding-light_on_primary").fill(ON_PRIMARY);
  await page.getByTestId("branding-dark_primary").fill("#9ec1ff");
  await page.getByTestId("branding-dark_on_primary").fill("#000000");
  await page.getByTestId("branding-sender-address").fill(`hello@${BRANDING_SENDER_DOMAIN}`);
  await page.getByTestId("branding-logo-choose").click();
  await page.getByTestId("library-dialog").getByTestId("library-add").first().click();
  await page.getByRole("button", { name: "Save branding" }).click();
  await expect(page.getByTestId("branding-saved")).toHaveText("Saved");

  await page.getByTestId("branding-check").click();
  await expect(page.getByTestId("branding-check-result")).toBeVisible();
  await expect(page.getByTestId("branding-record-ownership")).toContainText("missing");
  await expect(page.getByTestId("branding-sender-panel")).toContainText("Not verified yet");

  await page.goto(`/w/${workspace}/settings/share-links`);
  await page.getByTestId("make-calendar-link").click();
  await page.getByTestId("client-link-create").click();
  const link = await page.getByTestId("client-link-address").inputValue();
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const client = await context.newPage();
  await client.goto(link);
  await client.getByTestId("share-open").click();
  const logo = client.locator("main img");
  await expect(logo).toBeVisible();
  await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  const primary = await client
    .locator("div.contents")
    .first()
    .evaluate((element) => (element as HTMLElement).style.getPropertyValue("--color-primary"));
  expect(primary).toBe(PRIMARY);
  await expectNoPolicyViolation(client);
  await context.close();
});
