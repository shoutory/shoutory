import { expect, test } from "@playwright/test";
import {
  confirmEmail,
  inviteMember,
  loadFounder,
  memberHeaders,
  newAccount,
  signIn,
  signUp,
} from "../support/journey";
import { waitForLink } from "../support/mail";
import { APP_ORIGIN } from "../support/stack";

// The mailed confirmation is often opened where the invitation link never was: the start page still shows the
// invitation. It leaves the founder's workspace as it found it.
const LABEL = "confirmed-invitation";
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };

test("a person who confirms in a fresh browser is shown the invitation and joins by it", async ({
  browser,
  page,
  request,
}) => {
  const founder = await loadFounder();
  const workspace = founder.workspace;
  const account = newAccount(LABEL);
  const fresh = () =>
    browser.newContext({
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: memberHeaders(LABEL),
    });
  await inviteMember(page, workspace.id, account.email);

  const first = await fresh();
  await signUp(await first.newPage(), account);
  await first.close();

  const second = await fresh();
  const other = await second.newPage();
  await confirmEmail(other, await waitForLink({ to: account.email, path: "/auth/verify" }));
  await signIn(other, account);
  await other.getByTestId("my-invitation-accept").click();
  await expect(other.getByTestId("workspace-name")).toHaveText(workspace.name);
  await second.close();

  const members = await request.get(`/api/v1/workspaces/${workspace.id}/members?limit=100`);
  const listed = ((await members.json()) as { data: { user_id: string; name: string }[] }).data;
  const joined = listed.find((member) => member.name === account.name);
  const removed = await request.delete(`/api/v1/workspaces/${workspace.id}/members/${joined?.user_id}`, {
    headers: WEB_CLIENT,
  });
  expect(removed.status()).toBe(200);
});
