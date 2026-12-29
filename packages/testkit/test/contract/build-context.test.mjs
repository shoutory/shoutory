import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, matchesGlob } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (path) => readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");

// Docker's rule: the last pattern that matches a path or one of its parent folders decides, `!` puts it back, and a
// leading or trailing slash counts for nothing.
// https://docs.docker.com/build/concepts/context/#dockerignore-files, read 2026-12-29.
function outsideContext(paths, ignore) {
  const rules = ignore
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  return paths.filter((path) => {
    const parts = path.split("/");
    const prefixes = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
    let excluded = false;
    for (const rule of rules) {
      const pattern = rule.replace(/^!/, "").replace(/^\/+|\/+$/g, "");
      if (prefixes.some((prefix) => matchesGlob(prefix, pattern))) excluded = !rule.startsWith("!");
    }
    return excluded;
  });
}

const referenced = () => JSON.parse(read("tsconfig.json")).references.map((one) => one.path);

test("every project the root tsconfig.json references is inside the image's build context", () => {
  assert.ok(referenced().length > 0, "no reference was found");
  assert.deepEqual(outsideContext(referenced(), read(".dockerignore")), []);
});

// A rule can take a project's sources and leave its folder, so one source of each project is asked for by name.
const sourceOf = (reference) => {
  const folder = reference.endsWith(".json") ? dirname(reference) : reference;
  const [file] = globSync(`${folder}/src/**/*.{ts,tsx}`, { cwd: root }).sort();
  assert.ok(file, `${folder} has no source file`);
  return file.replaceAll("\\", "/");
};

test("one source file of every referenced project is inside the image's build context", () => {
  assert.deepEqual(outsideContext(referenced().map(sourceOf), read(".dockerignore")), []);
});

test("a referenced project the build context leaves out is named", () => {
  const slashed = "/perf/\ne2e/\n!/e2e/keep/\n**/*.ts\n";
  assert.deepEqual(
    outsideContext(["perf/a", "e2e/b", "e2e/keep/c", "packages/cli", "packages/cli/a.ts"], slashed),
    ["perf/a", "e2e/b", "packages/cli/a.ts"],
  );
  const ignore = "perf\ne2e\ndocs/*\n!docs/developers\n**/dist\n";
  const paths = ["packages/cli", "e2e", "perf/tsconfig.json", "docs/developers/a", "docs/b", "a/dist/c"];
  assert.deepEqual(outsideContext(paths, ignore), ["e2e", "perf/tsconfig.json", "docs/b", "a/dist/c"]);
});
