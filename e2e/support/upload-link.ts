import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { waitForFreshCode } from "./restore";
import { nextTotp } from "./totp";

// A key made on the API keys screen, and the upload link a tool call with it answers.
const PROTOCOL = "2026-07-28";

// The server asks for a code only once ten minutes have passed since the last proof, and a code is accepted once, so
// one is spent only when it asks. The page then sends the create again by itself.
async function createAnsweringStepUp(page: Page, secret: string): Promise<void> {
  const answered = page.waitForResponse(
    (response) => response.request().method() === "POST" && response.url().endsWith("/api-keys"),
  );
  await page.getByTestId("key-create").click();
  if ((await answered).status() !== 403) return;
  await waitForFreshCode();
  await page.getByTestId("stepup-code").fill(await nextTotp(secret));
  await page.getByTestId("stepup-submit").click();
}

export async function makeKey(page: Page, secret: string, name: string, scope: string): Promise<string> {
  await page.getByTestId("key-new").click();
  await page.getByTestId("key-name").fill(name);
  const box = page.getByTestId(`key-scope-${scope}`);
  if (!(await box.getByRole("checkbox").isChecked())) await box.click();
  await createAnsweringStepUp(page, secret);
  await page.getByTestId("key-show").click();
  const key = (await page.getByTestId("key-secret").textContent()) ?? "";
  await page.getByTestId("key-saved").click();
  await page.getByTestId("key-done").click();
  await expect(page.getByTestId("key-secret")).toBeHidden();
  return key;
}

export async function callTool(
  request: APIRequestContext,
  key: string,
  name: string,
  args: Record<string, unknown>,
) {
  return request.post("/mcp", {
    headers: {
      authorization: `Bearer ${key}`,
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL,
          "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
  });
}

export async function uploadLink(
  request: APIRequestContext,
  key: string,
  workspace: string,
  size: number,
): Promise<string> {
  const answer = await callTool(request, key, "create_upload_link", {
    workspace_id: workspace,
    filename: "cover.png",
    content_type: "image/png",
    size_bytes: size,
  });
  const body = (await answer.json()) as { result: { structuredContent: { upload_url: string } } };
  return body.result.structuredContent.upload_url;
}
