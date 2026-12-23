import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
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

function checkManifest(manifest: Record<string, unknown>): void {
  expect([manifest.name, manifest.license]).toEqual(["n8n-nodes-shoutory", "MIT"]);
  expect(manifest.keywords).toContain("n8n-community-node-package");
  expect(manifest).not.toHaveProperty("private");
  expect(manifest).not.toHaveProperty("type");
  expect(manifest.dependencies ?? {}).toEqual({});
  expect(manifest.n8n).toEqual({
    n8nNodesApiVersion: 1,
    credentials: ["dist/credentials/ShoutoryApi.credentials.js"],
    nodes: ["dist/nodes/Shoutory/Shoutory.node.js", "dist/nodes/ShoutoryTrigger/ShoutoryTrigger.node.js"],
  });
}

it("the packed n8n package loads with require and reads no environment or file", () => {
  run("pnpm", ["exec", "tsc", "-b", "integrations/n8n"]);
  run("node", ["scripts/stage-package.mjs", "n8n"]);
  const out = mkdtempSync(join(tmpdir(), "tarball-n8n-"));
  try {
    run("pnpm", ["pack", "--pack-destination", out], join(root, ".artifacts/stage/n8n"));
    const tarball = readdirSync(out).find((file) => file.endsWith(".tgz")) ?? "";
    expect(tarball).toMatch(/^n8n-nodes-shoutory-\d/);
    run("tar", ["-xzf", tarball], out);
    const dir = join(out, "package");
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    checkManifest(manifest);
    const files = listFiles(dir);
    expect(files.filter((file) => !file.startsWith("dist/"))).toEqual([
      "LICENSE",
      "README.md",
      "package.json",
    ]);
    // Nothing is installed next to the unpacked package, so a require of any other package fails here.
    const load = createRequire(join(dir, "package.json"));
    for (const file of [...manifest.n8n.nodes, ...manifest.n8n.credentials] as string[]) {
      const exported = file.split("/").at(-1)?.split(".")[0] ?? "";
      expect(load(join(dir, file))[exported], file).toBeTypeOf("function");
    }
    for (const file of files.filter((one) => one.endsWith(".js"))) {
      expect(readFileSync(join(dir, file), "utf8"), file).not.toMatch(/process\.env|["'](node:)?fs["'/]/);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 60_000);
