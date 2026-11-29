// Run alone after a build, from the repository root (needs Docker; refuses to start when another container runs):
//
//   node perf/baseline/page-load.mjs [loads per page, default 20]
//
// Cold loads of the composer and of a post's detail page on the production image, over the stack's https origin. Each
// load is a new browser context that holds only the signed-in session, so nothing is cached. A page counts as loaded
// when its heading is on screen.
import { spawnSync } from "node:child_process";
import os from "node:os";

const { startStack, flagRemovalDate, APP_ORIGIN } = await import("../../e2e/support/stack.ts");
const { prepareSimulators, publishSimulators, removeSimulatorFiles, simulatorBrowserArgs } = await import(
  "../../e2e/fixtures/simulators.ts"
);
const { confirmEmail, createOrganization, newAccount, signIn, signUp, workspaceIdOf } = await import(
  "../../e2e/support/journey.ts"
);
const { waitForLink } = await import("../../e2e/support/mail.ts");
const { chromium } = await import("@playwright/test");

const LOADS = Number(process.argv[2] ?? 20);
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" }).stdout.trim();
if (docker("ps", "-q") !== "") throw new Error("another container is running: a measurement runs alone");

const percentile = (sorted, share) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)];
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (ms) => Math.round(ms);
  return {
    n: sorted.length,
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted.at(-1)),
  };
};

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
    return page.evaluate(() => {
      const [navigation] = performance.getEntriesByType("navigation");
      return {
        domContentLoaded: navigation.domContentLoadedEventEnd,
        load: navigation.loadEventEnd,
        heading: performance.now(),
        lcp: window.__lcp,
      };
    });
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
      ["domContentLoaded", "load", "heading", "lcp"].map((key) => [
        key,
        summary(runs.map((run) => run[key])),
      ]),
    );
  }
  await browser.close();
  const machine = {
    cpu: os.cpus()[0]?.model,
    threads: os.cpus().length,
    ramGiB: Math.round(os.totalmem() / 2 ** 30),
    platform: `${os.type()} ${os.release()}`,
    node: process.version,
  };
  process.stdout.write(`${JSON.stringify({ machine, loadsPerPage: LOADS, pages: results })}\n`);
} finally {
  stack.down();
  removeSimulatorFiles(files);
}
