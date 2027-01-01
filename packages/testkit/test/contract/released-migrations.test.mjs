import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RELEASES, releasedProblems } from "../../scripts/released-migrations.mjs";

const dir = fileURLToPath(new URL("../../../db/migrations", import.meta.url));
const shipped = () =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .map((name) => ({ name, bytes: readFileSync(join(dir, name)) }));

const changed = (files) =>
  files.map((file) =>
    file.name.startsWith("0003_") ? { ...file, bytes: Buffer.concat([file.bytes, Buffer.from("\n")]) } : file,
  );
const renamed = (files) =>
  files.map((file) => (file.name.startsWith("0003_") ? { ...file, name: "0003_other.sql" } : file));
const missing = (files) => files.filter((file) => !file.name.startsWith("0003_"));
const grown = (files) => [...files, { name: "9999_later.sql", bytes: Buffer.from("SELECT 1;") }];

const CASES = [
  ["the migrations as they are", (files) => files, 0],
  ["a later file added", grown, 0],
  ["a released file changed", changed, 1],
  ["a released file renamed", renamed, 1],
  ["a released file gone", missing, 1],
];

for (const [title, alter, problems] of CASES) {
  test(`released migrations: ${title}`, () => {
    const found = releasedProblems(RELEASES, alter(shipped()));
    assert.equal(found.length, problems * RELEASES.length, found.join("; "));
  });
}

test("released migrations: at least the release people run is listed", () => {
  assert.ok(RELEASES.some(({ version }) => version === "0.7.0"));
});
