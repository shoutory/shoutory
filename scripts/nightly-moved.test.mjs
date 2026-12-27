import { strict as assert } from "node:assert";
import { test } from "node:test";
import { moved } from "./nightly-moved.mjs";

const SHA = "a".repeat(40);
const config = (revision) => ({
  config: { Labels: revision ? { "org.opencontainers.image.revision": revision } : {} },
});
const said = (image) => () => JSON.stringify(image);

test("a nightly is built unless the published image says it was built from this commit", () => {
  const rows = [
    ["main did not move", said(config(SHA)), false],
    ["main did not move, an index", said({ "linux/amd64": config(SHA) }), false],
    ["main moved", said(config("b".repeat(40))), true],
    ["an image without the label", said(config()), true],
    ["no image yet", () => assert.fail("manifest unknown"), true],
  ];
  for (const [name, inspect, built] of rows) {
    assert.equal(moved({ sha: SHA, inspect, log: () => undefined }), built, name);
  }
});

test("an image that could not be read is named in the log", () => {
  const lines = [];
  const inspect = () => {
    throw new Error("manifest unknown");
  };
  moved({ sha: SHA, inspect, log: (line) => lines.push(line) });
  assert.match(lines.join("\n"), /manifest unknown/);
});
