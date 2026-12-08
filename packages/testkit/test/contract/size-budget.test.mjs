import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { STEPS } from "../../../../scripts/verify.mjs";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

// A file of random text does not shrink under gzip, so its compressed size is about its size. It is planted at run time.
function runStep(limit, bytes) {
  const step = STEPS.find((one) => one.name === "size-budget");
  assert.ok(step, "the size-budget step exists");
  const dir = mkdtempSync(join(tmpdir(), "size-budget-"));
  try {
    writeFileSync(join(dir, "planted.js"), randomBytes(bytes).toString("base64"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "planted",
        private: true,
        devDependencies: { "@size-limit/file": "*" },
        "size-limit": [{ path: "planted.js", limit, gzip: true }],
      }),
    );
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "junction");
    const [command, ...args] = step.command;
    return spawnSync(command, args, { cwd: dir, encoding: "utf8" }).status;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a planted file over its size limit fails the step", () => {
  assert.notEqual(runStep("1 kB", 20_000), 0);
});

test("a planted file under its size limit passes the step", () => {
  assert.equal(runStep("100 kB", 2_000), 0);
});
