import { expect, test } from "@playwright/test";
import { ALL_HOSTS } from "../fixtures/simulators-plan";
import { BRANDING_SENDER_DOMAIN, loadFounder } from "../support/journey";
import { APP_ORIGIN, appSearchDomains, lookedUpNames } from "../support/stack";

// The breach check is the one documented outside call: its range lookup carries five hex characters of a hash.
const BREACH_CHECK = "api.pwnedpasswords.com";

test("the app makes no outbound telemetry call: the DNS sidecar saw only the breach check and the provider hosts of the journeys, the browser only the app origin", async ({
  page,
}) => {
  const origins = new Set<string>();
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) origins.add(new URL(request.url()).origin);
  });
  const { workspace } = await loadFounder();
  for (const path of [
    `/w/${workspace.id}`,
    `/w/${workspace.id}/settings/members`,
    "/account/security",
    "/admin/releases",
    "/admin/flags",
  ]) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
  }
  expect([...origins]).toEqual([APP_ORIGIN]);

  // Every name the app looked up outside the stack since it started, which includes every journey that ran before this
  // row. The breach check must appear, or a dead sidecar would pass this row. A name is allowed when it is the breach
  // host or a simulator host, or a name under one (a Bluesky handle is looked up as `_atproto.<handle>`). The host's
  // search domains are inherited by the container, and a refused name is retried under each of them, so those forms of
  // an allowed name are the same call.
  // The branding journey's sender-domain check looks up the domain and its record names (`_dmarc.<domain>`, `_shoutory-sender.<domain>`).
  const bases = [BREACH_CHECK, BRANDING_SENDER_DOMAIN, ...ALL_HOSTS];
  const suffixes = ["", ...appSearchDomains().map((domain) => `.${domain}`)];
  const allowed = (name: string) =>
    bases.some((base) =>
      suffixes.some((suffix) => name === `${base}${suffix}` || name.endsWith(`.${base}${suffix}`)),
    );
  const names = lookedUpNames();
  expect(names).toContain(BREACH_CHECK);
  expect(names.filter((name) => !allowed(name))).toEqual([]);
});
