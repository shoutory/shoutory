import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const guide = readFileSync(join(root, "docs/self-host/mail-authentication.md"), "utf8");

// [record, the name `shoutory mail check` looks it up under, as a dig line]
const RECORDS = [
  ["SPF", /^dig \+short TXT example\.test$/m],
  ["DMARC", /^dig \+short TXT _dmarc\.example\.test$/m],
  ["DKIM", /^dig \+short TXT <selector>\._domainkey\.example\.test$/m],
];

for (const [record, line] of RECORDS) {
  test(`the mail guide names the ${record} record and shows the dig line that reads it`, () => {
    assert.match(guide, new RegExp(`^## ${record}$`, "m"), `no ${record} section`);
    assert.match(guide, line, `no dig line for ${record}`);
  });
}

test("the mail guide points to the command that checks the three records and says a missing record is advice", () => {
  assert.match(guide, /shoutory mail check/);
  assert.match(guide, /exits 0/);
});
