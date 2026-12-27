import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const files = globSync(
  ["{apps,packages}/*/test/integration/**/*.test.ts", "packages/providers/*/test/integration/**/*.test.ts"],
  { cwd: root },
).map((file) => file.replaceAll("\\", "/"));
const text = (file) => readFileSync(join(root, file), "utf8");

// The functions whose body reads the cluster's visibility horizon, from the migrations themselves: each offers a row only
// once no transaction older than it runs anywhere in the cluster. A later definition of a name replaces the earlier one.
function horizonFunctions() {
  const found = new Map();
  for (const file of globSync("packages/db/migrations/*.sql", { cwd: root }).sort()) {
    const definition = /CREATE (?:OR REPLACE )?FUNCTION app\.(\w+)\([\s\S]*?\bAS (\$\w*\$)([\s\S]*?)\2/g;
    for (const [, name, , body] of text(file).matchAll(definition)) {
      found.set(name, body.includes("pg_snapshot_xmin"));
    }
  }
  return [...found].filter(([, reads]) => reads).map(([name]) => name);
}

// A call of one of them, the snapshot itself, or the relay, which calls the claim of the outbox. A name alone, as in a list
// of grants or signatures, reads nothing.
const functions = horizonFunctions();
const CALLS = new RegExp(`\\b(?:${functions.join("|")})\\(|pg_snapshot_xmin|createOutboxRelay\\(`);
// It calls the notification readers only to see who is refused, and reads no row of an answer.
const ASKS_ONLY_WHO_MAY = ["packages/db/test/integration/notification-centre.test.ts"];

test("an integration file that reads the visibility horizon is named *.horizon.test.ts, so it runs alone", () => {
  assert.ok(functions.includes("outbox_claim"), "the migrations were not read");
  const readers = files.filter((file) => CALLS.test(text(file)));
  assert.notEqual(readers.length, 0);
  assert.deepEqual(
    readers.filter((file) => !file.endsWith(".horizon.test.ts") && !ASKS_ONLY_WHO_MAY.includes(file)),
    [],
  );
  assert.deepEqual(
    ASKS_ONLY_WHO_MAY.filter((file) => !readers.includes(file)),
    [],
    "an exception that no longer calls a reader",
  );
});

test("the horizon files are their own integration project, run after the others one at a time, and the step runs both", () => {
  const config = readFileSync(join(root, "vitest.config.ts"), "utf8");
  assert.match(
    config,
    /name: "integration-horizon"[\s\S]*?sequence: \{ groupOrder: 1 \}[\s\S]*?maxWorkers: 1[\s\S]*?fileParallelism: false/,
  );
  assert.match(config, /exclude: \[\.\.\.exclude, horizonFiles\]/);
  const verify = readFileSync(join(root, "scripts/verify.mjs"), "utf8");
  assert.match(verify, /vitest\("integration", "integration", "integration-horizon"\)/);
});
