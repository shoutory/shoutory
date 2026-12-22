import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const CHECKBOX_IMPORT = /import\s*\{[^}]*\bCheckbox\b[^}]*\}\s*from\s*"react-aria-components"/;

// React Aria's Checkbox draws nothing of its own, so without the box a tick is invisible. Every checkbox in a file
// needs its own box and the `group` class the box reads its state from.
function problemsOf(source) {
  if (!CHECKBOX_IMPORT.test(source)) return [];
  const checkboxes = source.match(/<Checkbox\b[\s\S]*?<\/Checkbox>/g) ?? [];
  if (checkboxes.length === 0) return ["a Checkbox is imported and none is rendered with children"];
  return checkboxes.flatMap((one) => [
    ...(one.includes("<Box />") ? [] : ["a Checkbox without <Box />"]),
    ...(/["\s`]group["\s`]|BOX_LABEL/.test(one) ? [] : ["a Checkbox without the group class"]),
  ]);
}

test("every checkbox of the web app shows its box", () => {
  const files = globSync("apps/web/src/**/*.tsx", { cwd: root }).filter(
    (file) => !file.endsWith(".test.tsx"),
  );
  assert.ok(files.length >= 100, "fewer than 100 web files were scanned");
  const found = files.flatMap((file) =>
    problemsOf(readFileSync(join(root, file), "utf8")).map((why) => `${file.replaceAll("\\", "/")}: ${why}`),
  );
  assert.deepEqual(found, []);
});

const IMPORT = 'import { Checkbox } from "react-aria-components";\n';

test("the rule refuses a checkbox with no box or no group, and accepts one with both", () => {
  const cases = [
    ['<Checkbox className="flex">Name</Checkbox>', 2],
    ['<Checkbox className="group flex">Name</Checkbox>', 1],
    ['<Checkbox className="flex"><Box />Name</Checkbox>', 1],
    ['<Checkbox className="group flex"><Box />Name</Checkbox>', 0],
    ['<Checkbox className="group"><Box /></Checkbox><Checkbox className="group">Name</Checkbox>', 1],
  ];
  for (const [source, problems] of cases) assert.equal(problemsOf(IMPORT + source).length, problems, source);
});
