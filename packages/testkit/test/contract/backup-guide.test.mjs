import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (file) => readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");

// The text of one heading, up to the next heading of the same or a higher level.
function section(markdown, heading) {
  const level = heading.indexOf(" ");
  const start = markdown.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `no heading "${heading}"`);
  const body = markdown.slice(start + heading.length + 2);
  const next = new RegExp(`^#{1,${level}} `, "m").exec(body);
  return next === null ? body : body.slice(0, next.index);
}

test("the README and the guide name the same things to keep", () => {
  const list = section(read("docs/self-host/backup-restore.md"), "## What to keep");
  const guide = [...list.matchAll(/^- \*\*(.+?)\*\*/gm)].map((found) => found[1].toLowerCase());
  const line = /Keep all of these: ([\s\S]+?)\.\s/.exec(section(read("README.md"), "### Backup and restore"));
  assert.ok(line, "the README does not name the things to keep");
  const readme = line[1]
    .replaceAll("\n", " ")
    .split(/, | and /)
    .map((name) => name.toLowerCase());
  assert.ok(guide.length > 0, "the guide names nothing to keep");
  assert.deepEqual([...readme].sort(), [...guide].sort());
});

test("the install steps end with the outside check", () => {
  const steps = section(read("README.md"), "## Quick start");
  const last = steps.split("The rest of this page")[0].trimEnd().split("\n\n").at(-1);
  assert.match(last, /\/readyz/, "the last install step does not ask for /readyz");
  assert.match(last, /mails?\b[\s\S]*phone/, "the last install step does not say who is told");
});
