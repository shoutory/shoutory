import { strict as assert } from "node:assert";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ROUTES = "apps/api/src/routes/**/*.ts";

// A file that declares a public route.
const hasPublicRoute = (text) => /\bpublicApi:\s*true\b/.test(text);
// A statement of a route file that changes a table, whatever the table.
const writesATable = (text) =>
  /\b(?:INSERT\s+INTO|UPDATE\s+(?:app|auth)\.\w+\s+SET|DELETE\s+FROM)\b/i.test(text);

function scanned(base) {
  return globSync(ROUTES, { cwd: base })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !/\.test\.ts$/.test(file));
}

const offenders = (base) =>
  scanned(base).filter((file) => {
    const text = readFileSync(join(base, file), "utf8");
    return hasPublicRoute(text) && writesATable(text);
  });

test("a file with a public route holds no statement that changes a table", () => {
  assert.ok(scanned(root).length >= 20, "fewer than 20 route files were scanned");
  assert.deepEqual(offenders(root), []);
});

function plant(files) {
  const base = mkdtempSync(join(tmpdir(), "public-routes-"));
  for (const [file, text] of Object.entries(files)) {
    const path = join(base, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return base;
}

test("the scan names a public route file that writes a table, and spares reads, definer calls and web-only files", () => {
  const base = plant({
    "apps/api/src/routes/a/writes.ts":
      'x({ publicApi: true });\ntx.query("UPDATE app.channels SET nickname = $1");',
    "apps/api/src/routes/a/inserts.ts":
      "x({ publicApi: true });\ntx.query(`INSERT INTO app.posts (id) VALUES ($1)`);",
    "apps/api/src/routes/a/deletes.ts": 'x({ publicApi: true });\ntx.query("DELETE FROM app.posts");',
    "apps/api/src/routes/a/reads.ts": 'x({ publicApi: true });\ntx.query("SELECT id FROM app.posts");',
    "apps/api/src/routes/a/definer.ts":
      'x({ publicApi: true });\ntx.query("SELECT app.channel_rename($1, $2, $3)");',
    "apps/api/src/routes/a/web.ts":
      'x({ policy: "session" });\ntx.query("UPDATE app.channels SET nickname = $1");',
    "apps/api/src/routes/a/writes.test.ts":
      'x({ publicApi: true });\ntx.query("UPDATE app.channels SET a = 1");',
  });
  try {
    const found = scanned(base).filter((file) => {
      const text = readFileSync(join(base, file), "utf8");
      return hasPublicRoute(text) && writesATable(text);
    });
    assert.deepEqual(found.sort(), [
      "apps/api/src/routes/a/deletes.ts",
      "apps/api/src/routes/a/inserts.ts",
      "apps/api/src/routes/a/writes.ts",
    ]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
