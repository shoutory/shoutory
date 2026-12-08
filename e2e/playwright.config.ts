import dns from "node:dns";
import { readFileSync } from "node:fs";
import { defineConfig } from "@playwright/test";
import { APP_HOST, BROWSER_ARGS_VARIABLE } from "./fixtures/simulators-plan";
import { FOUNDER_STATE } from "./support/journey";
import { APP_ORIGIN } from "./support/stack";
import { VISUAL_SNAPSHOT_PATH } from "./support/visual";

// The browser maps the app's `.test` name through its own resolver rules, but the requests a spec makes from Node
// (`page.request`, `request`, `route.fetch`) are made by Playwright's client, which resolves names with
// `dns.promises.lookup` (playwright-core 1.65.1, coreBundle.js `dualStackLookup`) and finds no such name. Every worker
// loads this file, so each sends the app's name to the loopback address, where the stack's https port is published.
const resolve = dns.promises.lookup;
dns.promises.lookup = ((host: string, options?: unknown) =>
  resolve(host === APP_HOST ? "127.0.0.1" : host, options as never)) as typeof resolve;

const A11Y = "a11y.spec.ts";
const QUALITY = [
  A11Y,
  ...["reflow", "focus", "recovery-download", "states"].map((name) => `${name}.spec.ts`),
];
const UX = "ux-acceptance.spec.ts";
const VISUAL = "rtl-visual.spec.ts";
// The journeys connect channels and publish in the founder's workspace, so they run after every spec that reads it.
const PUBLISHING = [
  "publish-journey.spec.ts",
  "schedule-journey.spec.ts",
  "calendar-drag.spec.ts",
  "import-journey.spec.ts",
  "feed-journey.spec.ts",
  "evergreen-journey.spec.ts",
  "calendar-journey.spec.ts",
  "share-journey.spec.ts",
  "board.spec.ts",
  "all-clients-journey.spec.ts",
  "sso-journey.spec.ts",
  "client-approval-journey.spec.ts",
];
// The restore drill ends with the database restored under the stack, so only a run that asks for it has the project,
// and that run has no other.
const RESTORE = "restore-drill.spec.ts";
const RESTORE_RUN = process.env.SHOUTORY_E2E_RESTORE === "true";
// Each project sends its own client address (the stack's compose overlay trusts the Docker gateway to say so), so the
// per-address limits of sign-up and sign-in count a project's people apart from every other project's.
const from = (n: number) => ({ extraHTTPHeaders: { "x-forwarded-for": `198.51.100.${n}` } });
const JOURNEY = { name: "journey", testMatch: "onboarding.spec.ts", use: from(1) };
// Screenshots differ between platforms, so baselines are made and compared on Linux only. A listing runs nothing, so it
// may show the visual cells on any machine for the contract tests.
const LINUX = process.platform === "linux" || process.argv.includes("--list");

// A worker loads this file again with arguments of its own, so only the runner checks the command line.
const selectsRestore = process.argv.some(
  (word, at) => word === "--project=restore" || (word === "--project" && process.argv[at + 1] === "restore"),
);
if (RESTORE_RUN && !process.env.TEST_WORKER_INDEX && !selectsRestore) {
  throw new Error("SHOUTORY_E2E_RESTORE=true runs only the restore drill: add --project restore");
}

// The first journey creates the founder, since sign-up closes after the first administrator; every other spec runs
// after it, as that founder, one at a time because they share the stack.
const FULL = [
  JOURNEY,
  {
    name: "founder",
    testIgnore: [
      "onboarding.spec.ts",
      "no-telemetry.spec.ts",
      UX,
      VISUAL,
      RESTORE,
      ...PUBLISHING,
      ...QUALITY,
    ],
    dependencies: ["journey"],
    use: { storageState: FOUNDER_STATE, ...from(2) },
  },
  // The accessibility spec is its own project, the longest of the quality checks, so a shard can hold it alone.
  {
    name: "a11y",
    testMatch: A11Y,
    // The founder project's keyboard spec makes the member this spec opens the challenge screen with.
    dependencies: ["founder"],
    use: { storageState: FOUNDER_STATE, ...from(3) },
  },
  {
    name: "quality",
    testMatch: QUALITY.filter((file) => file !== A11Y),
    dependencies: ["founder", "a11y"],
    use: { storageState: FOUNDER_STATE, ...from(4) },
  },
  // Before the UX checks, which change the workspace's members.
  ...(LINUX
    ? [
        {
          name: "visual-en",
          testMatch: VISUAL,
          grep: /\(\d+ px, en, /,
          snapshotPathTemplate: VISUAL_SNAPSHOT_PATH,
          dependencies: ["quality", "a11y"],
          use: { storageState: FOUNDER_STATE, ...from(5) },
        },
        {
          name: "visual-ar",
          testMatch: VISUAL,
          grep: /\(\d+ px, ar, /,
          snapshotPathTemplate: VISUAL_SNAPSHOT_PATH,
          dependencies: ["quality", "a11y", "visual-en"],
          use: { storageState: FOUNDER_STATE, ...from(6) },
        },
      ]
    : []),
  // Its last test makes the first journey's member leave the founder's workspace, so nothing that needs that member runs
  // after it.
  {
    name: "ux",
    testMatch: UX,
    dependencies: ["quality", "a11y", ...(LINUX ? ["visual-en", "visual-ar"] : [])],
    use: { storageState: FOUNDER_STATE, ...from(7) },
  },
  // After the checks that read the workspace, and in file order: the schedule journey sends to the channels the publish
  // journey connects.
  {
    name: "publish",
    testMatch: PUBLISHING,
    // The longest journey: 90 s of setup (sign-in, wizards, pages) and two 120 s waits for the worker's tick.
    timeout: 330_000,
    dependencies: ["founder", "quality", "a11y", "ux"],
    use: { storageState: FOUNDER_STATE, ...from(9) },
  },
  // Last, so the lookups it reads cover the start-up and every spec above, whatever the files are called.
  {
    name: "telemetry",
    testMatch: "no-telemetry.spec.ts",
    dependencies: ["founder", "quality", "a11y", "ux", "publish"],
    use: { storageState: FOUNDER_STATE, ...from(8) },
  },
];

const SHARDS = JSON.parse(readFileSync(new URL("./shards.json", import.meta.url), "utf8")) as Record<
  string,
  string[]
>;
function shardOf(projects: typeof FULL, shard: string | undefined): typeof FULL {
  if (!shard) return projects;
  const chosen = SHARDS[shard];
  if (!chosen) {
    throw new Error(`SHOUTORY_E2E_SHARD must be one of ${Object.keys(SHARDS).join(", ")}, not "${shard}"`);
  }
  const names = new Set([JOURNEY.name, "founder", ...chosen]);
  return projects
    .filter((project) => names.has(project.name))
    .map((project) => {
      if (!("dependencies" in project)) return project;
      const kept = project.dependencies.filter((name) => names.has(name));
      // A project that lost a dependency still runs after the founder project, whose specs make the state it needs.
      const dependencies =
        kept.length < project.dependencies.length ? [...new Set([...kept, "founder"])] : kept;
      return { ...project, dependencies };
    });
}

export default defineConfig({
  testDir: "./specs",
  globalSetup: "./global-setup.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  // On CI a shard stops after ten failures: enough to show the pattern, and a red run ends in minutes.
  maxFailures: process.env.CI ? 10 : 0,
  reporter: [["list"]],
  updateSnapshots: process.env.SHOUTORY_E2E_UPDATE_VISUAL === "true" ? "all" : "missing",
  use: {
    baseURL: APP_ORIGIN,
    // The stack's certificate comes from a run-local test CA that Node does not trust, and Node makes the runner's own
    // calls (`page.request`, `route.fetch`); the browser accepts the run's test certificates and does not pin them.
    ignoreHTTPSErrors: true,
    // The browser reaches the app's simulators by name; the arguments exist once the stack is up, so the setup passes
    // them in the environment and every worker reads them from here.
    launchOptions: { args: JSON.parse(process.env[BROWSER_ARGS_VARIABLE] ?? "[]") as string[] },
    // A trace holds cookies and typed values, which here are the run's own random test values in a stack that is deleted
    // with the job; a failed CI job uploads them for a few days.
    trace: "retain-on-failure",
  },
  projects: RESTORE_RUN
    ? [JOURNEY, { name: "restore", testMatch: RESTORE, dependencies: ["journey"] }]
    : shardOf(FULL, process.env.SHOUTORY_E2E_SHARD),
});
