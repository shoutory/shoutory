import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { overlaySql, recordLoss } from "./observe.mjs";

// A client the server ends while it is idle emits 'error'; an emitter with no listener throws it and ends the process.
test("a connection the server ends is recorded with its message and the process goes on", () => {
  const client = new EventEmitter();
  const lost = [];
  recordLoss(client, lost, () => 1234);
  assert.doesNotThrow(() =>
    client.emit("error", new Error("terminating connection due to administrator command")),
  );
  assert.deepEqual(lost, [{ at: 1234, message: "terminating connection due to administrator command" }]);
});

test("the preloaded libraries are given to ALTER SYSTEM as two separate names", () => {
  const statement = overlaySql().find((sql) => sql.includes("shared_preload_libraries"));
  assert.equal(statement, "ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements', 'auto_explain'");
});

test("every other overlay setting is a single quoted value", () => {
  const others = overlaySql().filter((sql) => !sql.includes("shared_preload_libraries"));
  assert.ok(others.length > 0);
  for (const sql of others) assert.match(sql, /^ALTER SYSTEM SET [\w.]+ = '[^',]+'$/);
});
