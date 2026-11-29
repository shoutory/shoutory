// Run alone after a build, from the repository root (needs Docker; refuses to start when another container runs):
//
//   node perf/baseline/page-load.mjs [loads per page, default 20]
//
// Cold loads of the composer and of a post's detail page on the production image, over the stack's https origin. Each
// load is a new browser context that holds only the signed-in session, so nothing is cached. A page counts as loaded
// when its heading is on screen.
import dns from "node:dns";
// The latency script also registers the loader hook that finds the e2e support files by their extensionless imports.
import { assertAlone, machine, summary, wholeArgument } from "./api-latency.mjs";

// Requests made from Node (`page.request`) resolve the app's `.test` name with `dns.promises.lookup`, which finds no such
// name; the e2e config sends it to the loopback address, where the stack's https port is published, and so does this.
const { APP_HOST } = await import("../../e2e/fixtures/simulators-plan.ts");
const resolveName = dns.promises.lookup;
dns.promises.lookup = (host, options) => resolveName(host === APP_HOST ? "127.0.0.1" : host, options);

const { startStack, flagRemovalDate, APP_ORIGIN } = await import("../../e2e/support/stack.ts");
const { prepareSimulators, publishSimulators, removeSimulatorFiles, simulatorBrowserArgs } = await import(
  "../../e2e/fixtures/simulators.ts"
);
const { confirmEmail, createOrganization, newAccount, signIn, signUp, workspaceIdOf } = await import(
  "../../e2e/support/journey.ts"
);
const { waitForLink } = await import("../../e2e/support/mail.ts");
const { chromium } = await import("@playwright/test");

const LOADS = wholeArgument(2, 20, "the loads per page");
assertAlone();

// The browser's own clock: the navigation's end, and the largest paint it had reported by the time the heading showed.
async function load(browser, state, url) {
  const context = await browser.newContext({ storageState: state, ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.__lcp = 0;
      new PerformanceObserver((list) => {
        window.__lcp = list.getEntries().at(-1)?.startTime ?? window.__lcp;
      }).observe({ type: "largest-contentful-paint", buffered: true });
    });
    await page.goto(url, { waitUntil: "load" });
    await page.locator("h1").first().waitFor();
    const heading = await page.evaluate(() => performance.now());
    // The browser may report the largest paint after the heading shows: wait for it, at most 3 s, and write none
    // (null) for a load that never reported one, so no value is made up.
    const painted = await page
      .waitForFunction(() => window.__lcp > 0, undefined, { timeout: 3000 })
      .then(
        () => true,
        () => false,
      );
    return await page
      .evaluate((seen) => {
        const [navigation] = performance.getEntriesByType("navigation");
        return {
          domContentLoaded: navigation.domContentLoadedEventEnd,
          load: navigation.loadEventEnd,
          lcp: seen ? window.__lcp : null,
        };
      }, painted)
      .then((read) => ({ ...read, heading }));
  } finally {
    await context.close();
  }
}

const files = await prepareSimulators();
const stack = startStack(flagRemovalDate(), files.env);
try {
  process.env.SHOUTORY_E2E_MAIL_URL = stack.mailUrl;
  publishSimulators(files, {
    port: stack.simulatorPort,
    controlPort: stack.controlPort,
    controlToken: stack.controlToken,
  });
  const browser = await chromium.launch({ args: simulatorBrowserArgs() });
  const owner = await browser.newContext({
    baseURL: APP_ORIGIN,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.77" },
  });
  const page = await owner.newPage();
  const account = newAccount("perf");
  await signUp(page, account);
  await confirmEmail(page, await waitForLink({ to: account.email, path: "/auth/verify" }));
  await signIn(page, account);
  await createOrganization(page, { organization: "Perf organization", workspace: "Perf workspace" });
  const workspace = workspaceIdOf(page.url());
  const draft = await page.request.post(`/api/v1/workspaces/${workspace}/posts`, {
    headers: { origin: APP_ORIGIN, "x-shoutory-client": "web" },
    data: { draft: { variants: [] } },
  });
  if (!draft.ok()) throw new Error(`the draft was refused: ${draft.status()} ${await draft.text()}`);
  const post = (await draft.json()).data.id;
  const state = await owner.storageState();
  await owner.close();

  const pages = { composer: `/w/${workspace}/posts/new`, postDetail: `/w/${workspace}/posts/${post}` };
  const results = {};
  for (const [name, path] of Object.entries(pages)) {
    const runs = [];
    for (let at = 0; at < LOADS; at += 1) runs.push(await load(browser, state, `${APP_ORIGIN}${path}`));
    results[name] = Object.fromEntries(
      ["domContentLoaded", "load", "heading", "lcp"].map((key) => {
        const observed = runs.map((run) => run[key]).filter((value) => value !== null);
        return [
          key,
          {
            ...(summary(observed) ?? { n: 0 }),
            loadsWithout: runs.length - observed.length,
          },
        ];
      }),
    );
  }
  await browser.close();
  process.stdout.write(`${JSON.stringify({ machine: machine(), loadsPerPage: LOADS, pages: results })}\n`);
} finally {
  stack.down();
  removeSimulatorFiles(files);
}
