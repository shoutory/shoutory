import { readFileSync } from "node:fs";
import { defineConfig } from "@playwright/test";
import { AGENT_CALLBACK, APP_HOST, BROWSER_ARGS_VARIABLE } from "./fixtures/simulators-plan";
import { otherBrowser } from "./support/browser";
import { PROXY_PORT } from "./support/browser-proxy";
import { FOUNDER_STATE } from "./support/journey";
import { routeAppNameToLoopback } from "./support/lookup-probe";
import { APP_ORIGIN } from "./support/stack";
import { VISUAL_SNAPSHOT_PATH } from "./support/visual";

// Every worker loads this file, so each routes the app's name to loopback for the requests a spec makes from Node.
routeAppNameToLoopback(APP_HOST);

const A11Y = "a11y.spec.ts";
const STATES = "states.spec.ts";
const QUALITY = [A11Y, STATES, ...["reflow", "focus", "recovery-download"].map((name) => `${name}.spec.ts`)];
const UX = "ux-acceptance.spec.ts";
const VISUAL = "rtl-visual.spec.ts";
const SEED_SPEC = "shard-setup.spec.ts";
const SCAN_SPEC = "secret-scan.spec.ts";
// The founder's own journeys. A journey spec named neither here nor below is in no project, so it cannot run by accident
// in the wrong place.
const FOUNDER_JOURNEYS = [
  "ai-keys-journey.spec.ts",
  "ai-usage-journey.spec.ts",
  "ai-writing-journey.spec.ts",
  "api-keys-journey.spec.ts",
  "audit-journey.spec.ts",
  "branding-journey.spec.ts",
  "composer-helpers-journey.spec.ts",
  "composer-languages-journey.spec.ts",
  "custom-roles-journey.spec.ts",
  "data-lifecycle-journey.spec.ts",
  "developers-journey.spec.ts",
  "device-journey.spec.ts",
  "email-change-journey.spec.ts",
  "library-journey.spec.ts",
  "upload-journey.spec.ts",
  "links-journey.spec.ts",
  "magic-link-journey.spec.ts",
  "notification-settings-journey.spec.ts",
  "oauth-apps-journey.spec.ts",
  "oauth-consent-journey.spec.ts",
  "request-log-journey.spec.ts",
  "webhooks-journey.spec.ts",
];
// These connect channels and publish in the founder's workspace, so they run after every spec that reads it. They are two
// halves so that two shards can share the time; the first half runs first.
const JOURNEYS_A = [
  "all-clients-journey.spec.ts",
  "board.spec.ts",
  "calendar-drag.spec.ts",
  "calendar-journey.spec.ts",
  "client-approval-journey.spec.ts",
];
const JOURNEYS_B = [
  "composer-preview-journey.spec.ts",
  "evergreen-journey.spec.ts",
  "feed-journey.spec.ts",
  "import-journey.spec.ts",
  "mcp-agent-journey.spec.ts",
  "publish-journey.spec.ts",
  "schedule-journey.spec.ts",
  "share-journey.spec.ts",
  "sso-journey.spec.ts",
  "team-work-journey.spec.ts",
];
// The longest journey: 90 s of setup (sign-in, wizards, pages) and two 120 s waits for the worker's tick.
const JOURNEY_TIMEOUT = 330_000;
// The restore drill ends with the database restored under the stack, so only a run that asks for it has the project,
// and that run has no other.
const RESTORE = "restore-drill.spec.ts";
const RESTORE_RUN = process.env.SHOUTORY_E2E_RESTORE === "true";
// An install that sends no mail: asking for the project is what starts its stack without one.
const NO_MAIL = "no-mail-invite.spec.ts";
// Each project sends its own client address (the stack's compose overlay trusts the Docker gateway to say so), so the
// per-address limits of sign-up and sign-in count a project's people apart from every other project's.
const from = (n: number) => ({ extraHTTPHeaders: { "x-forwarded-for": `198.51.100.${n}` } });
const JOURNEY = { name: "journey", testMatch: "onboarding.spec.ts", use: from(1) };
// The states and the pictures are too long for one job each, so each is cut into projects a shard holds alone. A
// state is named in its test's title, a picture's width, language and theme in the brackets at the end.
const STATE_PARTS = [
  { name: "states-errors", grep: / in its (error|offline) state /, address: 12 },
  { name: "states-empty", grep: / in its (empty|denied) state /, address: 15 },
];
const VISUAL_PARTS = [
  { name: "visual-en-light", grep: /\(\d+ px, en, light\)$/, address: 5 },
  { name: "visual-en-dark", grep: /\(\d+ px, en, dark\)$/, address: 16 },
  { name: "visual-ar-390", grep: /\(390 px, ar, /, address: 6 },
  { name: "visual-ar-768", grep: /\(768 px, ar, /, address: 17 },
  { name: "visual-ar-1440", grep: /\(1440 px, ar, /, address: 18 },
];
const STATE_NAMES = STATE_PARTS.map((part) => part.name);
// Screenshots differ between platforms, so baselines are made and compared on Linux only. A listing runs nothing, so it
// may show the visual cells on any machine for the contract tests.
const LINUX = process.platform === "linux" || process.argv.includes("--list");
const VISUAL_NAMES = LINUX ? VISUAL_PARTS.map((part) => part.name) : [];

// A worker loads this file again with arguments of its own, so only the runner checks the command line.
const selects = (name: string) =>
  process.argv.some(
    (word, at) => word === `--project=${name}` || (word === "--project" && process.argv[at + 1] === name),
  );
if (RESTORE_RUN && !process.env.TEST_WORKER_INDEX && !selects("restore")) {
  throw new Error("SHOUTORY_E2E_RESTORE=true runs only the restore drill: add --project restore");
}
// The stack and the workers read it from the environment, which they take from the runner.
if (selects("no-mail")) process.env.SHOUTORY_E2E_NO_MAIL = "true";
const NO_MAIL_RUN = process.env.SHOUTORY_E2E_NO_MAIL === "true";

// The first journey creates the founder with the admin link, since sign-up stays closed until there is an
// administrator; every other spec runs after it, as that founder, one at a time because they share the stack.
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
      NO_MAIL,
      SEED_SPEC,
      SCAN_SPEC,
      ...JOURNEYS_A,
      ...JOURNEYS_B,
      ...QUALITY,
    ],
    testMatch: [/(?<!-journey)\.spec\.ts$/, ...FOUNDER_JOURNEYS],
    dependencies: ["journey"],
    use: { storageState: FOUNDER_STATE, ...from(2) },
  },
  // The accessibility spec is the longest of the quality checks, so it is split by language and a shard holds each half
  // alone. The locale is the last thing in a title's brackets but for the theme.
  {
    name: "a11y-en",
    testMatch: A11Y,
    grep: /\((\d+ px, )?en(, (light|dark))?\)$/,
    // This spec opens the challenge screen with a member the founder's keyboard spec makes, or the seed.
    dependencies: ["founder"],
    use: { storageState: FOUNDER_STATE, ...from(3) },
  },
  {
    name: "a11y-ar",
    testMatch: A11Y,
    grep: /\((\d+ px, )?ar(, (light|dark))?\)$/,
    dependencies: ["founder", "a11y-en"],
    use: { storageState: FOUNDER_STATE, ...from(14) },
  },
  {
    name: "quality",
    testMatch: QUALITY.filter((file) => file !== A11Y && file !== STATES),
    dependencies: ["founder", "a11y-en", "a11y-ar"],
    use: { storageState: FOUNDER_STATE, ...from(4) },
  },
  ...STATE_PARTS.map(({ name, grep, address }) => ({
    name,
    testMatch: STATES,
    grep,
    dependencies: ["founder", "quality"],
    use: { storageState: FOUNDER_STATE, ...from(address) },
  })),
  // Before the UX checks, which change the workspace's members.
  ...VISUAL_PARTS.filter(() => LINUX).map(({ name, grep, address }, at) => ({
    name,
    testMatch: VISUAL,
    grep,
    snapshotPathTemplate: VISUAL_SNAPSHOT_PATH,
    dependencies: ["quality", "a11y-en", "a11y-ar", ...STATE_NAMES, ...VISUAL_NAMES.slice(0, at)],
    use: { storageState: FOUNDER_STATE, ...from(address) },
  })),
  // Its last test gives the pending invitee an organization of their own, so nothing after it may count on that person.
  {
    name: "ux",
    testMatch: UX,
    dependencies: ["quality", "a11y-en", "a11y-ar", ...STATE_NAMES, ...VISUAL_NAMES],
    use: { storageState: FOUNDER_STATE, ...from(7) },
  },
  // After the checks that read the workspace, and in file order: the schedule journey sends to the channels the publish
  // journey connects.
  {
    name: "journeys-a",
    testMatch: JOURNEYS_A,
    timeout: JOURNEY_TIMEOUT,
    dependencies: ["founder", "quality", "a11y-en", "a11y-ar", ...STATE_NAMES, "ux"],
    use: { storageState: FOUNDER_STATE, ...from(9) },
  },
  {
    name: "journeys-b",
    testMatch: JOURNEYS_B,
    timeout: JOURNEY_TIMEOUT,
    dependencies: ["founder", "quality", "a11y-en", "a11y-ar", ...STATE_NAMES, "ux", "journeys-a"],
    use: { storageState: FOUNDER_STATE, ...from(13) },
  },
  // What a shard's specs wrote, after all of them: the publish journey's own scan misses the journeys that follow it.
  {
    name: "secret-scan",
    testMatch: SCAN_SPEC,
    dependencies: ["founder", "ux", "journeys-a", "journeys-b"],
    use: { storageState: FOUNDER_STATE, ...from(11) },
  },
  // Last, so the lookups it reads cover the start-up and every spec above, whatever the files are called.
  {
    name: "telemetry",
    testMatch: "no-telemetry.spec.ts",
    dependencies: [
      "founder",
      "quality",
      "a11y-en",
      "a11y-ar",
      ...STATE_NAMES,
      "ux",
      "journeys-a",
      "journeys-b",
      "secret-scan",
    ],
    use: { storageState: FOUNDER_STATE, ...from(8) },
  },
];
// Makes the founder's state in a shard that does not run the founder's specs; a whole run has no use for it.
const SEED = {
  name: "seed",
  testMatch: SEED_SPEC,
  dependencies: ["journey"],
  use: { storageState: FOUNDER_STATE, ...from(10) },
};

const SHARDS = JSON.parse(readFileSync(new URL("./shards.json", import.meta.url), "utf8")) as Record<
  string,
  string[]
>;
const NO_MAIL_PROJECTS = [{ name: "no-mail", testMatch: NO_MAIL, use: from(19) }];

const OTHER = otherBrowser();
const REPORT = process.env.SHOUTORY_E2E_REPORT;

// Another engine runs the main journeys and what they need first: the pictures are Chromium's, and the scans of a
// run's traffic run in every gate.
function mainJourneys(projects: typeof FULL): typeof FULL {
  const names = new Set([JOURNEY.name, SEED.name, "journeys-a", "journeys-b"]);
  return projects.filter((project) => names.has(project.name));
}

function shardOf(projects: typeof FULL, shard: string | undefined): typeof FULL {
  if (OTHER && !shard) throw new Error("another browser needs SHOUTORY_E2E_SHARD");
  const cut = cutTo(projects, shard);
  return OTHER ? mainJourneys(cut) : cut;
}

function cutTo(projects: typeof FULL, shard: string | undefined): typeof FULL {
  if (!shard) return projects;
  const chosen = SHARDS[shard];
  if (!chosen) {
    throw new Error(`SHOUTORY_E2E_SHARD must be one of ${Object.keys(SHARDS).join(", ")}, not "${shard}"`);
  }
  // The founder's state comes from the founder's specs in the shard that runs them, from the seed in every other one.
  const state = chosen.includes("founder") ? "founder" : SEED.name;
  const names = new Set([JOURNEY.name, state, ...chosen]);
  return [...projects, SEED]
    .filter((project) => names.has(project.name))
    .map((project) => {
      if (!("dependencies" in project) || project.name === SEED.name) return project;
      const kept = project.dependencies.filter((name) => names.has(name));
      // A project that lost a dependency still runs after the state it needs.
      const dependencies = kept.length < project.dependencies.length ? [...new Set([...kept, state])] : kept;
      return { ...project, dependencies };
    });
}

// The browser reaches the app's simulators by name. Chromium takes resolver rules, which exist once the stack is up, so
// the setup passes them in the environment and every worker reads them from here; the others reach the simulators through
// the proxy. The app and the loopback, where the agent's client waits for the person, go around it, for the pages and for
// the runner's own calls.
const DIRECT = [APP_HOST, new URL(AGENT_CALLBACK).hostname].join(",");
const reach = OTHER
  ? {
      browserName: OTHER.name,
      connectOptions: { wsEndpoint: OTHER.wsEndpoint },
      proxy: { server: `http://127.0.0.1:${PROXY_PORT}`, bypass: DIRECT },
    }
  : { launchOptions: { args: JSON.parse(process.env[BROWSER_ARGS_VARIABLE] ?? "[]") as string[] } };

export default defineConfig({
  testDir: "./specs",
  globalSetup: "./global-setup.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  // On CI a shard stops after ten failures: enough to show the pattern, and a red run ends in minutes. A picture shard
  // runs to its end: every picture that differs is wanted from one run.
  maxFailures: process.env.CI && !process.env.SHOUTORY_E2E_SHARD?.startsWith("visual-") ? 10 : 0,
  // The repeat run compares the JSON of its passes.
  reporter: REPORT ? [["list"], ["json", { outputFile: REPORT }]] : [["list"]],
  updateSnapshots: process.env.SHOUTORY_E2E_UPDATE_VISUAL === "true" ? "changed" : "missing",
  use: {
    baseURL: APP_ORIGIN,
    // The stack's certificate comes from a run-local test CA that Node does not trust, and Node makes the runner's own
    // calls (`page.request`, `route.fetch`); the browser accepts the run's test certificates and does not pin them.
    ignoreHTTPSErrors: true,
    ...reach,
    // A trace holds cookies and typed values, which here are the run's own random test values in a stack that is deleted
    // with the job; a failed CI job uploads them for a few days.
    trace: "retain-on-failure",
  },
  projects: RESTORE_RUN
    ? [JOURNEY, { name: "restore", testMatch: RESTORE, dependencies: ["journey"] }]
    : NO_MAIL_RUN
      ? NO_MAIL_PROJECTS
      : shardOf(FULL, process.env.SHOUTORY_E2E_SHARD),
});
