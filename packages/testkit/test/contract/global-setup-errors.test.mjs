import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

// With the module cache on, Vitest 5.0.5 hands Vite a Buffer for cached modules, and formatting an error thrown from
// the TypeScript global setup then crashes with "code.charCodeAt is not a function", hiding the real error.
// The cache is only used from the second run on, so the run is made twice.
function integrationRun() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("SHOUTORY_")),
  );
  const result = spawnSync(
    process.execPath,
    ["node_modules/vitest/vitest.mjs", "run", "--project", "integration"],
    {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  return `${result.stdout}\n${result.stderr}`;
}

const PROBE = pathToFileURL(join(root, "e2e/support/lookup-probe.ts")).href;

// The child replaces the resolver the way the config file does (or leaves the real one's refusal in place) and runs the probe.
function probeRun(lookup) {
  const script = `import dns from "node:dns"; import { assertAppNameResolves } from ${JSON.stringify(PROBE)};
    dns.promises.lookup = ${lookup};
    assertAppNameResolves("app.shoutory.test").then(() => console.log("resolved"), (error) => console.log(error.message));`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("the global setup probe fails and names the lookup patch when the app's name does not resolve", () => {
  const refused = probeRun(
    `async () => { throw Object.assign(new Error("not found"), { code: "ENOTFOUND" }); }`,
  );
  assert.match(refused.stdout, /dns\.promises\.lookup patch in e2e\/playwright\.config\.ts/);
  const elsewhere = probeRun(`async () => ({ address: "203.0.113.9", family: 4 })`);
  assert.match(elsewhere.stdout, /dns\.promises\.lookup patch/);
  assert.match(probeRun(`async () => ({ address: "127.0.0.1", family: 4 })`).stdout, /^resolved/);
});

test("routing the app's name to loopback makes Node's lookup find it and leaves other names alone", () => {
  const script = `import dns from "node:dns"; import { routeAppNameToLoopback } from ${JSON.stringify(PROBE)};
    routeAppNameToLoopback("app.shoutory.test");
    Promise.all([dns.promises.lookup("app.shoutory.test"), dns.promises.lookup("127.0.0.2")])
      .then((found) => console.log(found.map((one) => one.address).join(" ")), (error) => console.log(error.message));`;
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.match(ran.stdout, /^127\.0\.0\.1 127\.0\.0\.2/);
});

test("a failing global setup prints its own error, even on a warm module cache", () => {
  integrationRun();
  const output = integrationRun();
  assert.match(output, /SHOUTORY_DATABASE_URL_OWNER is not set/);
  assert.doesNotMatch(output, /charCodeAt/);
});
