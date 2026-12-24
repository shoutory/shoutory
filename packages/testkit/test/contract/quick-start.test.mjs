import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { quickStartLines } from "../../../../scripts/quick-start.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const readme = readFileSync(join(root, "README.md"), "utf8");

test("the quick start the CI runs builds, makes the settings, starts the app and ends at the admin link", () => {
  const lines = quickStartLines(readme);
  assert.match(lines[0], /^docker build -f docker\/Dockerfile /);
  assert.match(lines[1], /^docker run --rm --user .* shoutory init http:\/\/localhost:3000$/);
  assert.match(lines.at(-2), /^docker compose -f docker\/compose\.yml up -d --wait$/);
  assert.match(lines.at(-1), /^docker compose -f docker\/compose\.yml run --rm shoutory admin link$/);
});

// The page tells the operator what to run from the folder the quick start leaves them in.
test("the command the web app shows for an admin link is the quick start's last line", () => {
  const source = readFileSync(join(root, "apps/web/src/auth/admin-command.tsx"), "utf8");
  const shown = /ADMIN_LINK_COMMAND = "([^"]+)"/.exec(source)?.[1];
  assert.equal(shown, quickStartLines(readme).at(-1));
});

test("a README with Windows line ends reads the same, and one with no quick start is refused", () => {
  const windows = readme.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n");
  assert.deepEqual(quickStartLines(windows), quickStartLines(readme));
  assert.throws(() => quickStartLines("# Shoutory\n"), /no quick start/);
});
