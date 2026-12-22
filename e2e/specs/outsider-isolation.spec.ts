import { randomUUID } from "node:crypto";
import { type APIResponse, expect, type Page, test } from "@playwright/test";
import {
  confirmEmail,
  createClient,
  type Founder,
  loadFounder,
  newAccount,
  signIn,
  signUp,
} from "../support/journey";
import { waitForLink } from "../support/mail";
import { makeKey, uploadLink } from "../support/upload-link";

test("an outsider with an account sees no trace of the workspace: not in the list, /w/<id> shows not-found, its members API answers not-found", async ({
  page,
  browser,
}) => {
  const founder = await loadFounder();
  const other = await createClient(page, `Other client ${founder.account.tag}`);
  await page.goto(`/w/${other.id}/settings/members`);
  const outsider = newAccount("outsider");
  await page.getByTestId("invite-open").click();
  await page.getByTestId("invite-email").fill(outsider.email);
  // An admin, so the outsider's own members list is one the server answers (a viewer would be refused it).
  await page.getByTestId("invite-role").click();
  await page.getByTestId("invite-role-admin").click();
  await page.getByTestId("invite-submit").click();
  await expect(page.getByTestId("invite-email")).toBeHidden();

  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const seen = await guest.newPage();
  await signUp(seen, outsider);
  await confirmEmail(seen, await waitForLink({ to: outsider.email, path: "/auth/verify" }));
  await signIn(seen, outsider);
  await seen.goto(await waitForLink({ to: outsider.email, path: "/invite/" }));
  await seen.getByTestId("invite-accept").click();
  await expect(seen.getByTestId("workspace-name")).toHaveText(other.name);

  const mine = await seen.request.get("/api/v1/workspaces");
  const listed = JSON.stringify(await mine.json());
  expect(listed).toContain(other.name);
  expect(listed).not.toContain(founder.workspace.id);
  expect(listed).not.toContain(founder.workspace.name);

  await seen.goto(`/w/${founder.workspace.id}`);
  await expect(seen.getByTestId("not-found")).toBeVisible();
  await expect(seen.getByTestId("workspace-name")).toHaveCount(0);

  const own = await seen.request.get(`/api/v1/workspaces/${other.id}/members`);
  expect(own.status()).toBe(200);
  const refused = await refusalOf(
    await seen.request.get(`/api/v1/workspaces/${founder.workspace.id}/members`),
  );
  const unknown = await refusalOf(await seen.request.get(`/api/v1/workspaces/${randomUUID()}/members`));
  expect(refused.status).toBe(404);
  expect(refused).toEqual(unknown);

  await seesNoUploadLink(page, seen, founder);
  await guest.close();
});

// An upload link of the founder's key tells the outsider nothing, not even that it exists.
async function seesNoUploadLink(page: Page, seen: Page, founder: Founder): Promise<void> {
  await page.goto(`/w/${founder.workspace.id}/settings/api-keys`);
  const name = `outsider upload ${founder.account.tag}`;
  const key = await makeKey(page, founder.secret, name, "drafts:create");
  await seen.goto(await uploadLink(page.request, key, founder.workspace.id, 10));
  await expect(seen.getByTestId("upload-unknown")).toBeVisible();
  await expect(seen.getByTestId("upload-name")).toHaveCount(0);
  const row = page.getByTestId("key-row").filter({ hasText: name });
  await row.locator('[data-testid^="key-revoke-"]').click();
  await page.getByRole("dialog").getByTestId("confirm-run").click();
  await expect(row).toHaveAttribute("data-state", "revoked");
}

async function refusalOf(answer: APIResponse): Promise<{ status: number; code: unknown }> {
  const body = (await answer.json()) as { error?: { code?: unknown }; code?: unknown };
  return { status: answer.status(), code: body.error?.code ?? body.code };
}
