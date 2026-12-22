import { expect, test } from "@playwright/test";
import { saveBranding } from "../support/branding";
import { createClient, createMember, founderClient, loadFounder } from "../support/journey";
import { CONNECTORS } from "../support/publishing";
import { plantedFlags } from "../support/stack";

// A shard that does not run the founder's specs makes here, through the product's own screens, what its specs read from
// them: a second client with a connected channel and a member who signs in with a code, and the saved settings whose
// screens are pictured.
test("a second client with a channel, and a member of both clients", async ({ page, browser }) => {
  const founder = await loadFounder();
  const second = await createClient(page, `Keyboard target ${founder.account.tag}`);
  await createMember({ browser, inviter: page, label: "keyboard", workspaces: [founder.workspace, second] });
  // Not in the founder's own client, whose specs count its channels and send to them.
  await CONNECTORS.mastodon(page, second.id);
  await page.goto(`/o/${second.organization}`);
  const row = page.locator(`[data-testid="all-clients-row"][data-workspace="${second.id}"]`);
  await expect(row.locator('[data-health="ok"]')).toBeVisible();
});

test("the live flag is switched on for the instance", async ({ page }) => {
  const { key } = plantedFlags().live;
  await page.goto("/admin/flags");
  await page.getByTestId(`override-${key}`).click();
  await page.getByTestId(`override-${key}-on`).click();
  await expect(page.getByTestId(`flag-${key}`)).toHaveAttribute("data-state", "on");
});

test("the founder keeps a digest time", async ({ page }) => {
  const { workspace } = await loadFounder();
  await page.goto(`/w/${workspace.id}/settings/notifications`);
  await page.getByTestId("digest-time").fill("07:30");
  await page.getByTestId("digest-save").click();
  await expect(page.getByTestId("digest-saved")).toHaveText(/\S/);
});

test("the organization has a brand with a sender", async ({ page, request }) => {
  const { id: workspace, organization } = await founderClient(page);
  await saveBranding(page, request, { workspace, organization });
});
