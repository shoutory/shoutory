import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const MIGRATIONS = "packages/db/migrations/*.sql";

// The tables that count AI usage. The cap lives in the workspace's settings alone, so a lowered one binds at once.
const COUNTING = ["ai_workspace_counters", "ai_calls"];
const A_CAP = /(?:^|_)(?:cap|limit|allowance|budget)(?:_|$)/;

const CREATED = /CREATE TABLE (?:IF NOT EXISTS )?app\.(\w+) \(\n([\s\S]*?)\n\)/g;
const ADDED = /ALTER TABLE (?:ONLY )?app\.(\w+)\s+ADD COLUMN (?:IF NOT EXISTS )?(\w+)/g;

function columnsOf(sql) {
  const columns = [];
  for (const [, table, body] of sql.matchAll(CREATED)) {
    for (const [, column] of body.matchAll(/^ {4}([a-z_]\w*) /gm)) columns.push([table, column]);
  }
  for (const [, table, column] of sql.matchAll(ADDED)) columns.push([table, column]);
  return columns.filter(([table]) => COUNTING.includes(table));
}

const copiesOfTheCap = (sql) =>
  columnsOf(sql)
    .filter(([, column]) => A_CAP.test(column))
    .map(([table, column]) => `${table}.${column}`);

const migrations = () =>
  globSync(MIGRATIONS, { cwd: root })
    .sort()
    .map((file) => readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n"))
    .join("\n");

test("no table that counts AI usage holds a copy of the cap", () => {
  const sql = migrations();
  for (const table of COUNTING) {
    assert.ok(columnsOf(sql).filter(([name]) => name === table).length >= 3, `${table} was not read`);
  }
  assert.deepEqual(copiesOfTheCap(sql), []);
});

test("the scan names a cap column planted in a counting table, at its creation or later", () => {
  const planted = [
    "CREATE TABLE app.ai_workspace_counters (\n    day date NOT NULL,\n    daily_credit_cap bigint\n);",
    "ALTER TABLE app.ai_calls ADD COLUMN credit_limit bigint;",
    "CREATE TABLE app.workspace_ai_settings (\n    daily_credit_cap bigint\n);",
  ].join("\n");
  assert.deepEqual(copiesOfTheCap(planted), [
    "ai_workspace_counters.daily_credit_cap",
    "ai_calls.credit_limit",
  ]);
});
