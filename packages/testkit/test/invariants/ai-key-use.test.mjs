import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const OPENER = "packages/ai/src/key-use.ts";
const ENVELOPE = "packages/core/src/crypto/envelope.ts";
const read = (path) => readFileSync(join(root, path), "utf8");

// `open` by name, or the whole module, from the envelope: static, re-exported or dynamic.
const CRYPTO = `["']@shoutory/core/crypto(?:/envelope)?["']`;
const OPENS = [
  new RegExp(`(?:import|export)\\s*\\{[^}]*(?<![\\w.])open(?![\\w])[^}]*\\}\\s*from\\s*${CRYPTO}`),
  new RegExp(`(?:import|export)\\s*\\*(?:\\s*as\\s+\\w+)?\\s*from\\s*${CRYPTO}`),
  new RegExp(`import\\s*\\(\\s*${CRYPTO}`),
];
const openers = (files) =>
  files.filter(({ text }) => OPENS.some((pattern) => pattern.test(text))).map(({ path }) => path);

const aiSources = () =>
  globSync("packages/ai/{src,testing}/**/*.ts", { cwd: root })
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => ({ path, text: read(path) }));

test("only key-use.ts imports the open function in packages/ai", () => {
  const files = aiSources();
  assert.ok(files.length >= 4);
  assert.deepEqual(openers(files), [OPENER]);
});

test("a second importer of open is reported, in any spelling", () => {
  for (const text of [
    'import { open, type SealedSecret } from "@shoutory/core/crypto";',
    'import * as crypto from "@shoutory/core/crypto";',
    'export { open } from "@shoutory/core/crypto/envelope";',
    'const { open } = await import("@shoutory/core/crypto");',
  ])
    assert.deepEqual(
      openers([{ path: "packages/ai/src/other.ts", text }]),
      ["packages/ai/src/other.ts"],
      text,
    );
});

// The caller of the sealing function chooses neither the IV nor the cipher mode: both lists are exact.
const SEAL_PARAMETERS = ["plaintext", "aad", "keys", "salt"];
const AAD_FIELDS = ["formatVersion", "scopeId", "ownerId", "credentialKind", "generation"];

function shapeOf(source) {
  const parameters = /export function seal\(([^)]*)\)/.exec(source)?.[1] ?? "";
  const fields = /export interface Aad \{([^}]*)\}/.exec(source)?.[1] ?? "";
  const names = (list, separator) =>
    list
      .split(separator)
      .map((part) => part.trim().split(/[?:]/)[0])
      .filter(Boolean);
  return { parameters: names(parameters, ","), fields: names(fields, ";") };
}
const EXACT = { parameters: SEAL_PARAMETERS, fields: AAD_FIELDS };

test("the sealing call has no IV or mode parameter", () => {
  assert.deepEqual(shapeOf(read(ENVELOPE)), EXACT);
});

test("a planted IV or mode parameter is reported", () => {
  const source = read(ENVELOPE);
  const planted = [
    source.replace("salt?: Uint8Array): StoredSecret", "salt?: Uint8Array, iv?: Buffer): StoredSecret"),
    source.replace("  generation: number;\n}", "  generation: number;\n  mode: string;\n}"),
  ];
  for (const changed of planted) {
    assert.notEqual(changed, source);
    assert.notDeepEqual(shapeOf(changed), EXACT);
  }
});
