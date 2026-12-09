import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The run's setup needs a stack, so what it must do is read from its source: the body of a top-level function, from its
// declaration to the closing brace at the start of a line.
const source = readFileSync(new URL("./run.mjs", import.meta.url), "utf8");
const bodyOf = (name) => {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.notEqual(start, -1, `${name} is declared in run.mjs`);
  return source.slice(start, source.indexOf("\n}\n", start));
};

// A connected target made after the volume phase belongs to a person who reaches every copy, which the access resolution
// refuses; so every suite that loads targets makes them in its setup, with the helper person.
for (const name of ["setup", "setupSoak", "setupScale"]) {
  test(`the load targets are made in ${name}, not later`, () => {
    assert.match(bodyOf(name), /connectedTargets\(world\)/);
  });
}

test("the volume sources belong to a third person, never to the helper who owns the load targets", () => {
  const body = bodyOf("slimSources");
  assert.doesNotMatch(body, /world\.helper/);
  assert.match(body, /helperPerson\("measure volume"\)/);
});
