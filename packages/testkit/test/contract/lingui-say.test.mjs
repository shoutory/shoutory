import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../../../apps/web/src/", import.meta.url));

// Lingui's extractor sees `t` only where `useLingui` hands it out. A text written with a `t` that came in as a
// parameter is in no catalog, so it shows in English on the Arabic screens.
const HANDED_ON = /\bt\s*:\s*Say\b|\btype\s+Say\b/;

test("no function takes Lingui's `t` as a parameter", () => {
  const found = readdirSync(source, { recursive: true })
    .map(String)
    .filter((name) => /\.tsx?$/.test(name))
    .filter((name) => HANDED_ON.test(readFileSync(join(source, name), "utf8")))
    .map((name) => name.replaceAll("\\", "/"));
  assert.deepEqual(found, []);
});
