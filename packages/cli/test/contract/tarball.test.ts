import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const run = (file: string, args: string[], cwd = root): string =>
  execFileSync(file, args, { cwd, encoding: "utf8", shell: process.platform === "win32" && file === "pnpm" });

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
}

function stageAndPack(): { dir: string; cleanup: () => void } {
  run("pnpm", ["exec", "tsc", "-b", "packages/cli"]);
  run("node", ["scripts/stage-package.mjs", "cli"]);
  const out = mkdtempSync(join(tmpdir(), "tarball-cli-"));
  run("pnpm", ["pack", "--pack-destination", out], join(root, ".artifacts/stage/cli"));
  run("tar", ["-xzf", readdirSync(out).find((file) => file.endsWith(".tgz")) ?? ""], out);
  return { dir: join(out, "package"), cleanup: () => rmSync(out, { recursive: true, force: true }) };
}

function expectManifest(dir: string): void {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  expect(manifest.name).toBe("@shoutory/cli");
  expect(manifest.license).toBe("Apache-2.0");
  expect(manifest.engines.node).toBe(">=26.1");
  expect(manifest.bin).toEqual({ "shoutory-cli": "./dist/main.js" });
  expect(manifest).not.toHaveProperty("private");
  // Nothing of the AGPL packages comes with an install.
  expect(Object.keys(manifest.dependencies).sort()).toEqual(["jsonc-parser", "smol-toml", "zod"]);
}

function expectFiles(dir: string): void {
  const files = listFiles(dir);
  expect(readFileSync(join(dir, "dist/main.js"), "utf8")).toMatch(/^#!\/usr\/bin\/env node\n/);
  expect(files.filter((file) => file.includes(".test.") || file.includes("tsbuildinfo"))).toEqual([]);
  expect(files.filter((file) => !file.startsWith("dist/"))).toEqual([
    "LICENSE",
    "README.md",
    "package.json",
    "skills/shoutory/SKILL.md",
    "skills/shoutory/references/approval.md",
    "skills/shoutory/references/commands.md",
  ]);
  for (const file of files.filter((one) => one.endsWith(".js"))) {
    expect(readFileSync(join(dir, file), "utf8")).not.toMatch(/from ["']@shoutory\//);
  }
}

it("the published command line holds its program, its skill and no AGPL package", () => {
  const { dir, cleanup } = stageAndPack();
  try {
    expectManifest(dir);
    expectFiles(dir);
  } finally {
    cleanup();
  }
}, 60_000);
