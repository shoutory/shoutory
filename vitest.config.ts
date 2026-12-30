import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";
import { RERUN_TRIGGERS } from "./scripts/verify.mjs";

// The Lingui plugin is a dependency of apps/web only, so it is resolved from there.
const webDir = join(import.meta.dirname, "apps/web");
const { lingui } = (await import(
  pathToFileURL(createRequire(join(webDir, "package.json")).resolve("@lingui/vite-plugin")).href
)) as { lingui: (options: { macroTransform: boolean; cwd: string }) => Plugin };
const linguiForWeb = () => lingui({ macroTransform: true, cwd: webDir });

// The .mjs contract tests run only through `node --test`.
const exclude = ["**/node_modules/**", "**/dist/**", "**/*.test.mjs"];
const unit = ["{apps,packages}/*/src/**/*.test.ts", "packages/providers/*/src/**/*.test.ts"];
const web = ["apps/web/src/**/*.test.{ts,tsx}"];
const nodeExclude = [...exclude, "apps/web/**"];

const ssr = { resolve: { conditions: ["source"], externalConditions: ["source"] } };
// A global `source` condition would also pick the dangling `source` export of third-party packages
// (react-aria-components ships none), so only the workspace packages' own `source` targets are aliased.
const root = import.meta.dirname;
const workspaceSources = globSync("{apps,packages,packages/providers}/*/package.json", { cwd: root }).flatMap(
  (file) => {
    const pkg = JSON.parse(readFileSync(join(root, file), "utf8")) as {
      name?: string;
      exports?: Record<string, { source?: string } | string>;
    };
    return Object.entries(pkg.exports ?? {}).flatMap(([subpath, target]) =>
      pkg.name && typeof target === "object" && target.source
        ? [
            {
              find: new RegExp(`^${pkg.name}${subpath.slice(1)}$`),
              replacement: join(root, dirname(file), target.source),
            },
          ]
        : [],
    );
  },
);
const webResolve = { alias: workspaceSources };

// Each worker of these projects loads and renders the app in its own thread. With one worker per core, as Vitest
// starts them on a large machine, a test of 1.4 s alone took over 5 s and met its limit. Three is what a CI runner of
// four cores already starts. The four need the same number, because one run holds two of them.
const inProcess = { maxWorkers: Math.min(3, availableParallelism() - 1) };

// Vitest refuses one run of projects of a group whose worker caps differ, as `--files` with a unit and a contract file
// would be: the projects with no cap are in a group of their own.
const uncapped = { sequence: { groupOrder: 2 } };

const horizonFiles = "{apps,packages}/*/test/integration/**/*.horizon.test.ts";
const integrationInclude = [
  "{apps,packages}/*/test/integration/**/*.test.ts",
  "packages/providers/*/test/integration/**/*.test.ts",
];
const integration = {
  // The second file installs the job queue's schema into the template (the db package never imports the api).
  globalSetup: ["packages/db/test/global-setup.ts", "apps/api/test/global-setup.ts"],
  setupFiles: ["packages/db/test/support/trace-unlistened-pg-errors.ts"],
  hookTimeout: 30_000,
};

export default defineConfig({
  test: {
    forceRerunTriggers: RERUN_TRIGGERS,
    projects: [
      { ssr, test: { ...inProcess, name: "unit", include: unit, exclude: nodeExclude } },
      {
        ssr,
        test: {
          ...inProcess,
          name: "unit-chatham",
          include: unit,
          exclude: nodeExclude,
          pool: "forks",
          env: { TZ: "Pacific/Chatham" },
        },
      },
      {
        plugins: [linguiForWeb()],
        resolve: webResolve,
        test: { ...inProcess, name: "web", environment: "happy-dom", include: web, exclude },
      },
      {
        plugins: [linguiForWeb()],
        resolve: webResolve,
        test: {
          ...inProcess,
          name: "web-chatham",
          environment: "happy-dom",
          include: web,
          exclude,
          pool: "forks",
          env: { TZ: "Pacific/Chatham" },
        },
      },
      {
        ssr,
        test: {
          ...integration,
          name: "integration",
          // The sign-in tests run a dozen memory-hard password hashes each, and the database container shares the host's
          // cores: with every core busy a test of 1.9 s alone took 4.5 s (a hash 90 ms alone, 200 ms loaded) and met its
          // 5 s limit. Three files at a time keep it near 2 s, for a suite about 20 s longer.
          maxWorkers: 3,
          include: integrationInclude,
          exclude: [...exclude, horizonFiles],
        },
      },
      {
        ssr,
        test: {
          ...integration,
          name: "integration-horizon",
          // `outbox_claim` and the event readers offer a row only once no transaction older than it is running anywhere in
          // the cluster (the visibility horizon), so a file that reads one must not share the server with another file's
          // open transaction: some files hold one for seconds on purpose. These files are group 1 (`sequence.groupOrder`:
          // Vitest runs group 0, the other integration files, to its end first) and run one at a time.
          sequence: { groupOrder: 1 },
          maxWorkers: 1,
          fileParallelism: false,
          include: [horizonFiles],
          exclude,
        },
      },
      // The client libraries in their own languages, outside the integration globs: these need Python.
      {
        ssr,
        test: {
          ...integration,
          ...uncapped,
          name: "sdk",
          include: ["apps/api/test/sdk/**/*.test.ts"],
          exclude,
        },
      },
      {
        ssr,
        test: {
          ...uncapped,
          name: "contract",
          // The web bundle contract runs two full Vite builds in one hook, which the default 10 s cannot always hold.
          hookTimeout: 60_000,
          testTimeout: 30_000,
          include: [
            "{apps,packages}/*/test/contract/**/*.test.ts",
            "packages/providers/*/test/contract/**/*.test.ts",
          ],
          exclude,
        },
      },
    ],
  },
});
