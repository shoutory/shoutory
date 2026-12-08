import { strict as assert } from "node:assert";
import { test } from "node:test";
import { seedOne } from "../all-clients-seed.mjs";
import { seedMedia } from "./seed.mjs";

// The seeds of several workspaces are joined by newlines and sent as one query, so each must end its own statement.
test("a media seed and a post seed each end with a semicolon, so joined seeds are separate statements", () => {
  for (const sql of [seedMedia("ws-1", 3, "author-1"), seedOne("ws-1", 3)]) {
    assert.ok(sql.trimEnd().endsWith(";"), sql.trimEnd().slice(-40));
  }
});
