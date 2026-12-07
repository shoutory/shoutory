import { expect, test } from "@playwright/test";
import {
  OIDC_CLIENT_ID,
  OIDC_CLIENT_SECRET,
  OIDC_COMPANY_DOMAIN,
  OIDC_HOST,
  OIDC_PERSON,
} from "../fixtures/simulators-plan";
import { founderClient, loadFounder } from "../support/journey";
import { refreshStepUp } from "../support/quality";
import { stackRun } from "../support/stack";

// The sign-in leg needs the set-up step, so the two run in this order.
test.describe.configure({ mode: "serial" });

// The Owner sets up company sign-in on the panel against the provider simulator: the server reads the provider's
// documents over https from the simulator's host, so a wrong certificate, a refused address or a bad document would
// show here. A domain that publishes no record is never shown as verified. It runs after the visual checks, because the
// provider and the domain it leaves on the founder's organization change the picture of that panel.
test("an Owner saves the company provider, adds a domain and sees it stay unverified while no record is published", async ({
  page,
}) => {
  const founder = await loadFounder();
  const { organization } = await founderClient(page);
  await page.goto(`/o/${organization}/sso`);

  await page.getByTestId("sso-issuer").fill(`https://${OIDC_HOST}`);
  await page.getByTestId("sso-client-id").fill(OIDC_CLIENT_ID);
  await page.getByTestId("sso-client-secret").fill(OIDC_CLIENT_SECRET);
  await refreshStepUp(page, founder.secret);
  await page.getByTestId("sso-save").click();
  // The secret is never put back on the page, and what was saved comes back from the server.
  await expect(page.getByTestId("sso-client-secret")).toHaveValue("");
  await page.reload();
  await expect(page.getByTestId("sso-issuer")).toHaveValue(`https://${OIDC_HOST}`);
  await expect(page.getByTestId("sso-client-id")).toHaveValue(OIDC_CLIENT_ID);
  await expect(page.locator('main [role="alert"]')).toHaveCount(0);

  await page.getByTestId("sso-domain").fill(OIDC_COMPANY_DOMAIN);
  await page.getByTestId("sso-domain-add").click();
  const row = page.getByTestId("sso-domain-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(OIDC_COMPANY_DOMAIN);

  await page.getByTestId("sso-check").click();
  await expect(page.getByTestId("sso-check-missed")).toBeVisible();
  await expect(page.getByTestId("sso-check")).toBeVisible();
});

// The DNS sidecar forwards nothing, so the record can never be found in this stack. The proof is the one step the stack
// cannot give, so the domain is marked verified by the same database function the check calls once the record is
// found, run as the organization's Owner; everything after it is the real flow.
function markVerified(organization: string, domain: string): void {
  const sql = `BEGIN;
SELECT set_config('app.principal_kind', 'user', true),
  set_config('app.principal_id', (SELECT user_id::text FROM app.organization_members
    WHERE organization_id = '${organization}' AND org_role = 'owner' LIMIT 1), true);
SELECT app.sso_domain_mark_verified('${organization}',
  (SELECT id FROM app.organization_sso_domains WHERE organization_id = '${organization}' AND domain = '${domain}'),
  'e2e-domain-verified', decode(repeat('00', 32), 'hex'));
COMMIT;`;
  stackRun([
    "exec",
    "-T",
    "postgres",
    "psql",
    "-U",
    "postgres",
    "-d",
    "shoutory",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    sql,
  ]);
}

// Runs after the test above, which saved the provider and added the domain on the founder's organization.
test("a person at the verified company domain signs in with the company account and lands signed in", async ({
  browser,
  page,
}) => {
  const { organization } = await founderClient(page);
  markVerified(organization, OIDC_COMPANY_DOMAIN);
  await page.goto(`/o/${organization}/sso`);
  await expect(page.getByTestId("sso-domain-row")).toContainText(/\bVerified\b/);

  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const visitor = await guest.newPage();
  await visitor.goto("/sign-in");
  await visitor.getByTestId("sign-in-email").fill(OIDC_PERSON.email);
  await visitor.getByTestId("sso-start").click();
  await visitor.waitForURL((url) => !/^\/(sign-in|sso\/error)/.test(url.pathname));
  await expect(visitor.locator('main [role="alert"]')).toHaveCount(0);
  const session = await (await visitor.request.get("/api/auth/get-session")).json();
  expect(session?.data?.user?.email).toBe(OIDC_PERSON.email);
  await guest.close();
});
