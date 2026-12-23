import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { copyVerified, indexHashes } from "../../../../scripts/apt-debs.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");

function folders(t) {
  const root = mkdtempSync(join(tmpdir(), "apt-debs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [from, to] = [join(root, "from"), join(root, "to")];
  mkdirSync(from);
  mkdirSync(to);
  return { from, to };
}

test("a cached package is used only when its SHA-256 is the one in the package index", (t) => {
  const { from, to } = folders(t);
  writeFileSync(join(from, "good_1%3a2.0_all.deb"), "right");
  writeFileSync(join(from, "swapped_1.0_amd64.deb"), "wrong");
  writeFileSync(join(from, "gone_1.0_amd64.deb"), "right");
  writeFileSync(join(from, "notes.txt"), "right");
  const index = { "good=1:2.0": [sha("right")], "swapped=1.0": [sha("right")] };
  copyVerified(from, to, (name, version) => index[`${name}=${version}`] ?? []);
  assert.deepEqual(readdirSync(to), ["good_1%3a2.0_all.deb"]);
});

test("only a plain file is taken from the cache", (t) => {
  const { from, to } = folders(t);
  mkdirSync(join(from, "a_1_all.deb"));
  copyVerified(from, to, () => [sha("anything")]);
  assert.deepEqual(readdirSync(to), []);
});

test("a cache that was not restored copies nothing and asks the index nothing", (t) => {
  const { from, to } = folders(t);
  copyVerified(join(from, "absent"), to, () => assert.fail("asked"));
  assert.deepEqual(readdirSync(to), []);
});

test("the hashes of a version are read from the index records", () => {
  const records = `Package: a\nVersion: 1\nSHA256: ${sha("x")}\n\nPackage: a\nSHA256: ${sha("y")}\n`;
  assert.deepEqual(indexHashes(records), [sha("x"), sha("y")]);
});
