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

it("the published Node client holds its built files and needs no other package", () => {
  run("pnpm", ["exec", "tsc", "-b", "packages/sdk-node"]);
  run("node", ["scripts/stage-package.mjs", "sdk-node"]);
  const out = mkdtempSync(join(tmpdir(), "tarball-sdk-node-"));
  try {
    run("pnpm", ["pack", "--pack-destination", out], join(root, ".artifacts/stage/sdk-node"));
    run("tar", ["-xzf", readdirSync(out).find((file) => file.endsWith(".tgz")) ?? ""], out);
    const dir = join(out, "package");
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    expect([manifest.name, manifest.license, manifest.engines.node]).toEqual([
      "@shoutory/sdk-node",
      "Apache-2.0",
      ">=22.12",
    ]);
    expect(manifest).not.toHaveProperty("private");
    expect(manifest.dependencies).toEqual({});
    const files = listFiles(dir);
    expect(files.filter((file) => !file.startsWith("dist/"))).toEqual([
      "LICENSE",
      "README.md",
      "package.json",
    ]);
    // The README the repository shows in the package's folder is the one that ships.
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe(
      readFileSync(join(root, "packages/sdk-node/README.md"), "utf8"),
    );
    expect(files).toEqual(expect.arrayContaining(["dist/index.js", "dist/index.d.ts", "dist/generated.js"]));
    expect(files.filter((file) => file.includes(".test.") || file.includes("tsbuildinfo"))).toEqual([]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 60_000);
