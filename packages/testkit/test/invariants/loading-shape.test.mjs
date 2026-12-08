import { strict as assert } from "node:assert";
import { globSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

// A loading screen keeps the page's shape: the status region holds the shared loading component, never a bare
// "Loading" label that makes the page jump when its data arrives.
const BARE_LABEL = /role="status"[^>]*>\s*<Trans id="[^"]*loading[^"]*"/;

const screens = (base) =>
  globSync("apps/web/src/**/*.tsx", { cwd: base, exclude: (name) => name === "node_modules" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.endsWith(".test.tsx"))
    .sort();

const offenders = (base) =>
  screens(base).filter((file) => BARE_LABEL.test(readFileSync(join(base, file), "utf8")));

test("no screen shows a status region that holds only a loading label", () => {
  assert.ok(screens(root).length >= 100, "fewer than 100 files were scanned");
  assert.deepEqual(offenders(root), []);
});

test("the scan finds a status region that holds only a loading label", () => {
  const base = mkdtempSync(join(tmpdir(), "loading-shape-"));
  const file = "apps/web/src/planted.tsx";
  mkdirSync(dirname(join(base, file)), { recursive: true });
  writeFileSync(
    join(base, file),
    `export const Planted = () => <p role="status"><Trans id="planted.loading">Loading</Trans></p>;`,
  );
  assert.deepEqual(offenders(base), [file]);
});
