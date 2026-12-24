// An integration or browser test never takes the week, the week day or the hour from the real "now", and never reads
// Temporal.Now: such a test turns red when the week or the hour changes. A day taken from now is not refused here; it
// is left to the reader of the change. The match is on the text: a value that travels through a variable is not seen.
import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const FILES = [
  "{apps,packages}/*/test/{integration,support}/**/*.ts",
  "packages/providers/*/test/{integration,support}/**/*.ts",
  "e2e/{specs,support}/**/*.ts",
];
const SQL_NOW = String.raw`(?:\bnow\(\)|\bclock_timestamp\(\)|\bcurrent_timestamp\b)`;
const PART = "(?:dow|isodow|hour|week)";
const CALENDAR = [
  new RegExp(String.raw`\bdate_trunc\(\s*'week'[^;]{0,30}?${SQL_NOW}`, "gi"),
  new RegExp(String.raw`\bextract\(\s*${PART}\s+from\s[^;,)]{0,30}?${SQL_NOW}`, "gi"),
  new RegExp(String.raw`\bdate_part\(\s*'${PART}'\s*,[^;,)]{0,30}?${SQL_NOW}`, "gi"),
  /(?:\bnew Date\(\)|\bDate\.now\(\))[^;]{0,80}?\.get(?:UTC)?(?:Day|Hours)\(/g,
  /\bTemporal\.Now\b/g,
];

// The trimmed lines of a source text on which the real "now" becomes a week, a week day, an hour or a zone clock.
function realNow(text) {
  const lines = text.split(/\r?\n/);
  const source = lines.join("\n");
  const at = CALENDAR.flatMap((pattern) => [...source.matchAll(pattern)].map((found) => found.index));
  const numbers = at.map((index) => source.slice(0, index).split("\n").length - 1);
  return [...new Set(numbers)].sort((a, b) => a - b).map((number) => lines[number].trim());
}

const PLANTED = [
  ["the start of this week", "due_at = date_trunc('week', now()) + interval '9 hours'", true],
  ["the week day of now", "const weekday = new Date().getDay();", true],
  ["the UTC week day of now", "const weekday = new Date(Date.now() - 60_000).getUTCDay();", true],
  ["the hour of now", "const hour = new Date().getHours();", true],
  ["the UTC hour of now over two lines", "const hour = new Date()\n  .getUTCHours();", true],
  ["the database's week day", "SELECT extract(dow FROM now())", true],
  ["the database's ISO week day", "SELECT EXTRACT(ISODOW FROM (current_timestamp AT TIME ZONE 'UTC'))", true],
  ["the database's hour", "SELECT date_part('hour', clock_timestamp())", true],
  ["the database's week", "SELECT extract(week FROM now())", true],
  ["the zone clock", "const today = Temporal.Now.plainDateISO();", true],
  ["a row made due at once", "SET due_at = now() - interval '1 minute'", false],
  ["the hour of a stored time", "SELECT extract(hour FROM due_at), now()", false],
  ["a day taken from now", "const day = new Date().toISOString().slice(0, 10);", false],
];

for (const [title, source, refused] of PLANTED) {
  test(`the real-now check reads: ${title}`, () => {
    assert.equal(realNow(source).length > 0, refused);
  });
}

test("no integration or browser test takes the week or the hour from the real now", () => {
  const files = globSync(FILES, { cwd: root, exclude: (name) => name === "node_modules" });
  assert.ok(files.length >= 100, `only ${files.length} test files were read`);
  const found = files.flatMap((file) =>
    realNow(readFileSync(join(root, file), "utf8")).map((line) => `${file.replaceAll("\\", "/")}: ${line}`),
  );
  assert.deepEqual(found, []);
});
