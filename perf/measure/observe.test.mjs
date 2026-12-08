import { strict as assert } from "node:assert";
import { test } from "node:test";
import { overlaySql } from "./observe.mjs";

test("the preloaded libraries are given to ALTER SYSTEM as two separate names", () => {
  const statement = overlaySql().find((sql) => sql.includes("shared_preload_libraries"));
  assert.equal(statement, "ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements', 'auto_explain'");
});

test("every other overlay setting is a single quoted value", () => {
  const others = overlaySql().filter((sql) => !sql.includes("shared_preload_libraries"));
  assert.ok(others.length > 0);
  for (const sql of others) assert.match(sql, /^ALTER SYSTEM SET [\w.]+ = '[^',]+'$/);
});
