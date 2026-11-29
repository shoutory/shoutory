import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installHooks } from "../../../../scripts/install-hooks.mjs";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const HOOK = ".githooks/commit-msg";

function runHook(message) {
  const folder = mkdtempSync(join(tmpdir(), "commit-hook-"));
  try {
    const file = join(folder, "message");
    writeFileSync(file, message);
    return spawnSync("sh", [HOOK, file], { cwd: ROOT, encoding: "utf8" }).status;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const SUBJECT = "fix(api): keep a post published once";
const MESSAGES = [
  ["a conventional subject with a short body passes", `${SUBJECT}\n\nThe body says why.\n`, 0],
  ["a body line of exactly 100 characters passes", `${SUBJECT}\n\n${"a".repeat(100)}\n`, 0],
  ["a body line of 101 characters is refused", `${SUBJECT}\n\n${"a".repeat(101)}\n`, 1],
  ["a subject with no type is refused", "keep a post published once\n", 1],
];

for (const [name, message, status] of MESSAGES) {
  test(`the commit-msg hook: ${name}`, () => {
    assert.equal(runHook(message), status);
  });
}

test("installing the hooks points a checkout at the committed folder and leaves a tree with no .git alone", () => {
  const folder = mkdtempSync(join(tmpdir(), "install-hooks-"));
  try {
    assert.equal(installHooks(folder), false);
    execFileSync("git", ["init", "--quiet"], { cwd: folder });
    mkdirSync(join(folder, ".githooks"));
    assert.equal(installHooks(folder), true);
    const path = execFileSync("git", ["config", "core.hooksPath"], { cwd: folder, encoding: "utf8" });
    assert.equal(path.trim(), ".githooks");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
