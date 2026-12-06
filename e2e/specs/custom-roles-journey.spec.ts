import { type APIRequestContext, expect, test } from "@playwright/test";
import { createMember, loadFounder, memberHeaders, signInWithCode } from "../support/journey";
import { refreshStepUp } from "../support/quality";
import { setPreferences } from "../support/screens";
import { APP_ORIGIN } from "../support/stack";

// A custom role built on the roles page and held by a real member: the founder clones Editor, takes one permission off
// the copy and invites a person with it. What the person sees follows the permissions of the role, not its name.
// It runs in the founder's workspace, because a person may make only so many workspaces a day and the later specs need
// them; it leaves that workspace as it found it (the member removed, the role archived) so no other screen changes.
test.describe.configure({ mode: "serial" });

const LABEL = "custom-roles";
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };

interface RoleRow {
  id: string;
  key: string;
  name: string;
  permissions: string[];
}

async function rolesOf(request: APIRequestContext, workspace: string): Promise<RoleRow[]> {
  const answer = await request.get(`/api/v1/workspaces/${workspace}/roles`);
  return ((await answer.json()) as { data: RoleRow[] }).data;
}

async function leaveNoTrace(
  request: APIRequestContext,
  workspace: string,
  memberName: string,
  roleName: string,
): Promise<void> {
  const members = await request.get(`/api/v1/workspaces/${workspace}/members?limit=100`);
  const listed = ((await members.json()) as { data: { user_id: string; name: string }[] }).data;
  const person = listed.find((member) => member.name === memberName);
  if (person !== undefined) {
    const removed = await request.delete(`/api/v1/workspaces/${workspace}/members/${person.user_id}`, {
      headers: WEB_CLIENT,
    });
    expect(removed.status()).toBe(200);
  }
  const role = (await rolesOf(request, workspace)).find((row) => row.name === roleName);
  if (role === undefined) return;
  // The code check made to save the role is still fresh (ten minutes), and a second one would count against the
  // founder's limit on code checks, which the specs after this one need.
  const archived = await request.delete(`/api/v1/workspaces/${workspace}/roles/${role.id}`, {
    headers: WEB_CLIENT,
  });
  expect(archived.status()).toBe(200);
}

test("a role cloned from Editor without one permission hides what that permission opens", async ({
  browser,
  page,
  request,
}) => {
  const founder = await loadFounder();
  const workspace = founder.workspace.id;
  const roleName = `Reviewer ${founder.account.tag}`;
  let memberName = "";
  try {
    await page.goto(`/w/${workspace}/settings/roles`);
    await page.getByTestId("role-clone-editor").click();
    await page.getByTestId("role-name").fill(roleName);
    await page.getByTestId("role-code-posts.edit").click();
    await refreshStepUp(page, founder.secret);
    await page.getByTestId("role-submit").click();
    await expect(page.getByTestId("role-name")).toBeHidden();

    const made = (await rolesOf(request, workspace)).find((role) => role.name === roleName);
    if (made === undefined) throw new Error("the new role is not in the roles list");
    expect(made.permissions).not.toContain("posts.edit");
    expect(made.permissions).toContain("library.edit");

    // The founder, an Owner, writes posts; the person with the new role does not.
    await page.goto(`/w/${workspace}`);
    await expect(page.getByTestId("nav-new-post")).toBeVisible();
    const person = await createMember({
      browser,
      inviter: page,
      label: LABEL,
      workspaces: [founder.workspace],
      role: made.key,
    });
    memberName = person.account.name;
    const context = await browser.newContext({
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: memberHeaders(LABEL),
    });
    try {
      const member = await context.newPage();
      await setPreferences(member, "en", "light");
      await signInWithCode(member, person.account, person.secret);
      await member.goto(`/w/${workspace}`);
      await expect(member.getByTestId("nav-posts")).toBeVisible();
      await expect(member.getByTestId("nav-new-post")).toHaveCount(0);
    } finally {
      await context.close();
    }
  } finally {
    await leaveNoTrace(request, workspace, memberName, roleName);
  }
});
