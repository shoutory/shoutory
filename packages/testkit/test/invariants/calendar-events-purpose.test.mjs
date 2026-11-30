import { strict as assert } from "node:assert";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SKIPPED = new Set(["node_modules", "dist", ".git", ".artifacts", ".turbo"]);
const EXTENSIONS = ["ts", "tsx", "mts", "js", "cjs", "mjs"];
// The purpose is listed in the system-context file and used by the one event reader of a process, nowhere else.
const EXEMPT = ["apps/api/src/realtime/", "packages/db/src/context/"];
const PATTERN = /["'`]calendar_events["'`]/;

const inTestFile = (file) =>
  file.split("/").includes("test") || /\.test\.(ts|tsx|mts|js|cjs|mjs)$/.test(file);

function scannedFiles(base) {
  const exclude = (name) => SKIPPED.has(name);
  return globSync(`{apps,packages}/**/*.{${EXTENSIONS.join(",")}}`, { cwd: base, exclude })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !inTestFile(file) && !EXEMPT.some((prefix) => file.startsWith(prefix)))
    .sort();
}

const offenders = (base) =>
  scannedFiles(base).filter((file) => PATTERN.test(readFileSync(join(base, file), "utf8")));

test("the calendar events system purpose is used only under apps/api/src/realtime", () => {
  assert.ok(scannedFiles(root).length >= 10, "fewer than 10 files were scanned");
  assert.deepEqual(offenders(root), []);
});

function plant(files) {
  const base = mkdtempSync(join(tmpdir(), "calendar-events-purpose-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), content);
  }
  return base;
}

const USE = 'await withSystem(pool, "calendar_events", (tx) => tx.query("SELECT 1"));\n';
const FLAGGED = [
  ["a route", "apps/api/src/routes/events/other.ts", USE],
  ["a job", "apps/api/src/jobs/x.ts", USE],
  ["single quotes", "apps/api/src/y.ts", USE.replaceAll('"', "'")],
  ["another package", "packages/core/src/z.ts", USE],
];
for (const [title, file, content] of FLAGGED) {
  test(`the scan flags a planted use: ${title}`, () => {
    const base = plant({ [file]: content });
    try {
      assert.deepEqual(offenders(base), [file]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

const SPARED = [
  ["the realtime folder", "apps/api/src/realtime/reader.ts", USE],
  ["the system-context file", "packages/db/src/context/with-system.ts", '["calendar_events"]\n'],
  ["a test file", "apps/api/test/integration/x.ts", USE],
  ["another purpose", "apps/api/src/p.ts", 'withSystem(pool, "provider_documents", f);\n'],
];
for (const [title, file, content] of SPARED) {
  test(`the scan spares ${title}`, () => {
    const base = plant({ [file]: content });
    try {
      assert.deepEqual(offenders(base), []);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
