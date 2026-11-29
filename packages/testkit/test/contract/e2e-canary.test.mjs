import { strict as assert } from "node:assert";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const { canaryForms, leaksIn } = await import(pathToFileURL(join(root, "e2e/support/canary.ts")).href);

// A value with characters that every encoding changes: a slash, a plus, a quote and a space.
const CANARY = 'canary/value+with "quote" 1';

const FORMS = [
  ["raw", CANARY],
  ["percent-encoded", encodeURIComponent(CANARY)],
  ["hex", Buffer.from(CANARY).toString("hex")],
  ["base64", Buffer.from(CANARY).toString("base64")],
  ["JSON-escaped", JSON.stringify(CANARY).slice(1, -1)],
];

for (const [form, text] of FORMS) {
  test(`the canary scan reports a leak in the ${form} form, by name and form, never the value`, () => {
    const found = leaksIn(`before ${text} after`, { token: CANARY });
    assert.deepEqual(found, [`token (${form})`]);
    assert.ok(!found.join().includes(CANARY));
  });
}

test("the canary scan reports nothing for a haystack without the canary in any form", () => {
  assert.deepEqual(leaksIn("nothing secret in this log line", { token: CANARY }), []);
});

test("the canary scan covers raw, percent, hex, base64 and JSON-escaped forms and no fewer", () => {
  assert.deepEqual(
    canaryForms(CANARY).map(({ form }) => form),
    ["raw", "percent-encoded", "hex", "base64", "JSON-escaped"],
  );
});
