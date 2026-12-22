import { createHash, randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { BRANDING_SENDER_DOMAIN } from "./journey";
import { APP_ORIGIN } from "./stack";

export const BRAND_PRIMARY = "#0b5fd1";
const ON_PRIMARY = "#ffffff";
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

export async function fillBrand(page: Page): Promise<void> {
  await page.getByTestId("branding-name").fill("Agency Sample");
  await page.getByTestId("branding-light_primary").fill(BRAND_PRIMARY);
  await page.getByTestId("branding-light_on_primary").fill(ON_PRIMARY);
  await page.getByTestId("branding-dark_primary").fill("#9ec1ff");
  await page.getByTestId("branding-dark_on_primary").fill("#000000");
}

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

/** An Admin uploads a logo, saves the branding with a sender and checks the sender, whose records are missing here. */
export async function saveBranding(
  page: Page,
  request: APIRequestContext,
  { workspace, organization }: { workspace: string; organization: string },
): Promise<void> {
  await uploadLogo(request, workspace);
  await page.goto(`/o/${organization}/branding`);
  await fillBrand(page);
  await page.getByTestId("branding-sender-address").fill(`hello@${BRANDING_SENDER_DOMAIN}`);
  await page.getByTestId("branding-logo-choose").click();
  await page.getByTestId("library-dialog").getByTestId("library-add").first().click();
  await page.getByRole("button", { name: "Save branding" }).click();
  await expect(page.getByTestId("branding-saved")).toHaveText("Saved");
  await page.getByTestId("branding-check").click();
  await expect(page.getByTestId("branding-check-result")).toBeVisible();
}
