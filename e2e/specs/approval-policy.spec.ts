import { type APIRequestContext, expect, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { APP_ORIGIN } from "../support/stack";

// The approval policy editor against the real API: the policy is saved and read back through it, and the members are the
// real ones. Only the turn-off count is answered from a fixed body, because no post can wait for approval from any screen
// yet; which posts the count covers is proved against real rows in the database tests.
test.describe.configure({ mode: "serial" });

const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const policyUrl = (workspace: string) => `/api/v1/workspaces/${workspace}/approval-policy`;
const pageOf = (workspace: string) => `/w/${workspace}/settings/approval-policy`;

async function ownerOf(request: APIRequestContext, workspace: string) {
  const answer = await request.get(`/api/v1/workspaces/${workspace}/members?limit=100`);
  const members = ((await answer.json()) as { data: { user_id: string; name: string; role: string }[] }).data;
  const owner = members.find((member) => member.role === "owner");
  if (!owner) throw new Error("the founder workspace has no owner");
  return owner;
}

async function heldPolicy(request: APIRequestContext, workspace: string) {
  const answer = await request.get(policyUrl(workspace));
  return (
    (await answer.json()) as { data: { policy: { version: number } | null; approval_required: boolean } }
  ).data;
}

// Saves the policy of two steps, over whatever version the workspace holds now, and returns the owner it named.
async function savePolicy(request: APIRequestContext, workspace: string) {
  const owner = await ownerOf(request, workspace);
  const held = await heldPolicy(request, workspace);
  const saved = await request.put(policyUrl(workspace), {
    headers: WEB_CLIENT,
    data: {
      expected_version: held.policy?.version ?? null,
      deletes_need_approval: true,
      covered_origins: null,
      steps: [
        { kind: "members", min_approvals: 1, approver_ids: [owner.user_id] },
        { kind: "role", min_approvals: 1, role_key: "admin" },
      ],
    },
  });
  expect(saved.status()).toBe(200);
  return owner;
}

test("the editor announces a step reorder with Move down and previews what a post would need", async ({
  page,
  request,
}) => {
  const { workspace } = await loadFounder();
  const owner = await savePolicy(request, workspace.id);
  await page.goto(pageOf(workspace.id));
  await expect(page.getByTestId("approval-heading")).toBeVisible();
  await expect(page.getByTestId("approval-step")).toHaveCount(2);
  // A drag handle sits on each step for the mouse; the buttons are the way for a keyboard.
  await expect(page.getByTestId("approval-step-drag")).toHaveCount(2);

  const preview = page.getByTestId("approval-preview-step");
  await expect(preview.first()).toContainText("Step 1: At least 1 of");
  await expect(preview.first()).toContainText(owner.name);
  await expect(preview.nth(1)).toContainText("Step 2: At least 1 from anyone with the Admin role");

  await page.getByTestId("approval-step-down").first().click();
  await expect(page.getByTestId("approval-reorder-live")).toHaveText("Step 1 moved to position 2 of 2");
  await expect(preview.first()).toContainText("Step 1: At least 1 from anyone with the Admin role");
  await expect(page.getByTestId("approval-save")).not.toHaveAttribute("aria-disabled", "true");
});

test("turning approval off shows both counts the server gives, and turns it off only on the second press", async ({
  page,
  request,
}) => {
  const { workspace } = await loadFounder();
  await savePolicy(request, workspace.id);
  const confirmations: boolean[] = [];
  await page.route(
    (url) => url.pathname === `${policyUrl(workspace.id)}/deactivate`,
    (route) => {
      const { confirm } = route.request().postDataJSON() as { confirm: boolean };
      confirmations.push(confirm);
      if (confirm) return route.continue();
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ data: { waiting: 3, drafted: 2, deactivated: false } }),
      });
    },
  );
  await page.goto(pageOf(workspace.id));
  await page.getByTestId("approval-off").click();
  await expect(page.getByTestId("approval-waiting")).toHaveText(
    "3 posts waiting for approval will no longer need it and will publish at their time. Review them first.",
  );
  await expect(page.getByTestId("approval-drafted")).toHaveText(
    "2 posts sent for approval, or written by an agent that needs approval, will go back to draft.",
  );
  expect(confirmations).toEqual([false]);
  await expect(page.getByTestId("approval-off-dialog")).toContainText("This cannot be undone");

  await page.getByTestId("approval-off-confirm").click();
  await expect(page.getByTestId("approval-start")).toBeVisible();
  expect(confirmations).toEqual([false, true]);
  expect((await heldPolicy(request, workspace.id)).approval_required).toBe(false);
});
