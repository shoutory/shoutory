import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { outsideRepository } from "../../../../scripts/live-paths.mjs";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "live-paths-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// A junction needs no special right on Windows; elsewhere the type is ignored.
const linkIn = (name, target) => {
  const link = join(scratch, name);
  symlinkSync(target, link, "junction");
  return link;
};

const accepted = (path) => outsideRepository(path, "--credentials", () => undefined) !== undefined;

const rows = [
  ["a file in the repository", join(root, "x.json"), false],
  ["the repository itself", root, false],
  ["a folder whose name starts with two dots", `${root}..creds${sep}x.json`, false],
  ["a link into the repository", join(linkIn("in", join(root, "docs")), "x.json"), false],
  ["a link into it, then folders not yet there", join(linkIn("deep", root), "new", "x.json"), false],
  ["a link that leads nowhere", join(linkIn("dead", join(scratch, "gone")), "x.json"), false],
  ["a file beside the repository", join(root, "..", "x.json"), true],
  ["a file in a folder of its own", join(scratch, "x.json"), true],
];
// The long-path form is one Windows has.
if (process.platform === "win32")
  rows.push(["a file in the repository by its long-path form", `\\\\?\\${join(root, "x.json")}`, false]);

for (const [title, path, outside] of rows) {
  test(`${title} is ${outside ? "outside" : "refused"}`, () => assert.equal(accepted(path), outside));
}
