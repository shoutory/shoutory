import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const SDK = "provider-sdk";
const CORE = "core";
const CORE_ENTRIES = ["./counting", "./crypto", "./ledger/client", "./net"];
const CORE_FOLDERS = /^dist\/(?:counting|crypto|ledger|net)\//;
const REPOSITORY = "git+https://github.com/shoutory/shoutory.git";
const run = (file: string, args: string[], cwd = root): string =>
  execFileSync(file, args, { cwd, encoding: "utf8", shell: process.platform === "win32" && file === "pnpm" });

// The entry table of the "Write a provider" page is the one list of the SDK's public entries.
function documentedEntries(): string[] {
  const page = readFileSync(join(root, "docs/providers/write-a-provider.md"), "utf8");
  return [...page.matchAll(/^\| `(\.\/[^`]+)`\s*\|/gm)].map((match) => match[1] ?? "").sort();
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
}

function importsOf(text: string): string[] {
  const statement = /^\s*(?:(?:import|export)\b[^;"']*?\bfrom|import)\s*["']([^"']+)["']/gm;
  const dynamic = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  return [...text.matchAll(statement), ...text.matchAll(dynamic)].map((match) => match[1] ?? "");
}

// Every file reachable from the entries by relative imports, in the packed directory. A module is its script and its
// declaration file together.
function reachable(dir: string, entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = entries.map((file) => file.replace(/(?:\.d\.ts|\.js)$/, ""));
  for (let stem = queue.pop(); stem !== undefined; stem = queue.pop()) {
    if (seen.has(`${stem}.js`)) continue;
    for (const file of [`${stem}.js`, `${stem}.d.ts`]) {
      expect(existsSync(join(dir, file)), `${file} is imported but not in the package`).toBe(true);
      seen.add(file);
      for (const specifier of importsOf(readFileSync(join(dir, file), "utf8"))) {
        if (specifier.startsWith(".")) queue.push(posix.join(dirname(file), specifier).replace(/\.js$/, ""));
      }
    }
  }
  return seen;
}

const packageNameOf = (specifier: string): string =>
  specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");

function stageAndPack(name: string): { dir: string; cleanup: () => void } {
  // The package is built here, so the test does not depend on a dist folder a host happens to have.
  run("pnpm", ["exec", "tsc", "-b", `packages/${name}`]);
  if (!existsSync(join(root, "packages", name, "dist"))) {
    throw new Error(`the build of packages/${name} produced no dist folder`);
  }
  run("node", ["scripts/stage-package.mjs", name]);
  const out = mkdtempSync(join(tmpdir(), "tarball-"));
  run("pnpm", ["pack", "--pack-destination", out], join(root, ".artifacts/stage", name));
  const tarball = readdirSync(out).find((file) => file.endsWith(".tgz"));
  expect(tarball, "pnpm pack wrote no tarball").toBeDefined();
  run("tar", ["-xzf", tarball ?? ""], out);
  return { dir: join(out, "package"), cleanup: () => rmSync(out, { recursive: true, force: true }) };
}

interface PackedManifest {
  license: string;
  engines: { node: string };
  repository: { url: string };
  exports: Record<string, { types: string; default: string; "@shoutory/source"?: string }>;
  dependencies: Record<string, string>;
}

function expectManifest(manifest: PackedManifest, name: string): void {
  expect(manifest.license).toBe("Apache-2.0");
  expect(manifest.engines.node).toBe(">=26");
  expect(manifest.repository.url).toBe(REPOSITORY);
  expect(Object.keys(manifest.exports).sort()).toEqual(name === SDK ? documentedEntries() : CORE_ENTRIES);
  for (const entry of Object.values(manifest.exports)) expect(entry).not.toHaveProperty("@shoutory/source");
  for (const range of Object.values(manifest.dependencies)) expect(range).not.toMatch(/workspace:/);
}

function expectFiles(dir: string, manifest: PackedManifest, name: string): void {
  const entryFiles = Object.values(manifest.exports).flatMap((entry) => [
    entry.default.slice(2),
    entry.types.slice(2),
  ]);
  const files = listFiles(dir);
  expect(files.filter((file) => file.startsWith("dist/"))).toEqual([...reachable(dir, entryFiles)].sort());
  expect(files.filter((file) => !file.startsWith("dist/"))).toEqual(["LICENSE", "README.md", "package.json"]);

  const imported = new Set(
    files
      .filter((file) => /\.(?:js|d\.ts)$/.test(file))
      .flatMap((file) => importsOf(readFileSync(join(dir, file), "utf8")))
      .filter((specifier) => !specifier.startsWith(".") && !specifier.startsWith("node:"))
      .map(packageNameOf),
  );
  expect(Object.keys(manifest.dependencies).sort()).toEqual([...imported].sort());

  // Core ships only the folders of its four entries, never another folder an import happens to reach.
  if (name === CORE) {
    for (const file of files.filter((one) => one.startsWith("dist/"))) {
      expect(file, `${file} is outside the published core folders`).toMatch(CORE_FOLDERS);
    }
  }

  const licence = readFileSync(join(dir, "LICENSE"), "utf8");
  expect(licence).toBe(readFileSync(join(root, "scripts/stage-package/LICENSE-APACHE"), "utf8"));
  expect(licence).toContain("Version 2.0, January 2004");
}

describe.each([SDK, CORE])("%s", (name) => {
  it("the published tarball exposes only the documented entry points of the exports map", () => {
    // fails first because: there is no staging script, so there is nothing to pack
    const before = run("git", ["status", "--porcelain"]);
    const { dir, cleanup } = stageAndPack(name);
    try {
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackedManifest;
      expectManifest(manifest, name);
      expectFiles(dir, manifest, name);
    } finally {
      cleanup();
    }
    expect(run("git", ["status", "--porcelain"])).toBe(before);
    expect(existsSync(join(root, "packages/core/LICENSE"))).toBe(false);
  }, 60_000);
});
