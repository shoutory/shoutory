import { strict as assert } from "node:assert";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SKIPPED = new Set(["node_modules", "dist", ".git", ".artifacts", ".turbo"]);
const SOURCE_GLOB = "{apps,packages,packages/providers}/*/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
const MANIFEST_GLOB = "{package.json,{apps,packages,packages/providers}/*/package.json}";
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

// Refuses any import of, or dependency on, a payment provider or key-management vendor package in a workspace source
// folder or manifest. This file is the one place that lists the names; the free-text provider scan reads only the core
// source roots, never this folder, so the names here do not trip it. A name is added when the owner decides the
// provider or the vendor.
const EXACT = ["stripe", "@aws-sdk/client-kms", "@google-cloud/kms"];
const SCOPES = ["@stripe/", "@polar-sh/", "@paddle/", "@lemonsqueezy/"];
const SCOPE_PREFIXES = ["@azure/keyvault-"];

function packageOf(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? "");
}

function isVendor(specifier) {
  const name = packageOf(specifier);
  return (
    EXACT.includes(name) ||
    SCOPES.some((scope) => name.startsWith(scope)) ||
    SCOPE_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

// `import x from`, `import "x"`, `export ... from`, `import("x")` and `require("x")`.
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'`])([^"'`\s]+)\1/g;

function files(base, pattern) {
  return globSync(pattern, { cwd: base, exclude: (name) => SKIPPED.has(name) })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
}

function sourceOffenders(base) {
  return files(base, SOURCE_GLOB).flatMap((file) =>
    [...readFileSync(join(base, file), "utf8").matchAll(SPECIFIER)]
      .map((match) => match[2])
      .filter(isVendor)
      .map((specifier) => `${file}: ${specifier}`),
  );
}

function manifestOffenders(base) {
  return files(base, MANIFEST_GLOB).flatMap((file) => {
    const manifest = JSON.parse(readFileSync(join(base, file), "utf8"));
    return DEPENDENCY_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {}))
      .filter(isVendor)
      .map((name) => `${file}: ${name}`);
  });
}

const offenders = (base) => [...sourceOffenders(base), ...manifestOffenders(base)];

function plant(planted) {
  const base = mkdtempSync(join(tmpdir(), "no-vendor-"));
  for (const [file, content] of Object.entries(planted)) {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), content);
  }
  return base;
}

function offendersOf(planted) {
  const base = plant(planted);
  try {
    return offenders(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// The names are assembled here, so this file never carries one as a whole word for a scan to find.
const pay = ["str", "ipe"].join("");
const kms = ["@aws-sdk/client", "kms"].join("-");
const vault = ["@azure/key", "vault-keys"].join("");
const SOURCE = "packages/core/src/planted.ts";
const MANIFEST = "apps/api/package.json";
const manifestWith = (field, name) => `${JSON.stringify({ [field]: { [name]: "1.0.0" } })}\n`;

test("the real tree holds no payment or key-vendor package", () => {
  assert.ok(files(root, SOURCE_GLOB).length >= 10, "fewer than 10 source files were scanned");
  assert.ok(files(root, MANIFEST_GLOB).length >= 2, "fewer than 2 manifests were scanned");
  assert.deepEqual(offenders(root), []);
});

const FLAGGED = [
  ["an import", `import Pay from "${pay}";\n`, `${SOURCE}: ${pay}`],
  ["a named import over lines", `import {\n  a,\n} from '${pay}';\n`, `${SOURCE}: ${pay}`],
  ["a side-effect import", `import "${pay}";\n`, `${SOURCE}: ${pay}`],
  ["an export from", `export * from "${pay}";\n`, `${SOURCE}: ${pay}`],
  ["a named export from", `export { a } from "${pay}";\n`, `${SOURCE}: ${pay}`],
  ["a dynamic import", `const m = await import("${pay}");\n`, `${SOURCE}: ${pay}`],
  ["a require", `const m = require("${pay}");\n`, `${SOURCE}: ${pay}`],
  ["a subpath", `import x from "${pay}/x";\n`, `${SOURCE}: ${pay}/x`],
  ["a scoped wildcard", `import x from "@${pay}/x";\n`, `${SOURCE}: @${pay}/x`],
  ["a scoped prefix", `import x from "${vault}";\n`, `${SOURCE}: ${vault}`],
  ["a key-management client", `import x from "${kms}";\n`, `${SOURCE}: ${kms}`],
];
describe("the scan refuses", () => {
  for (const [title, content, expected] of FLAGGED) {
    test(title, () => assert.deepEqual(offendersOf({ [SOURCE]: content }), [expected]));
  }
  for (const field of DEPENDENCY_FIELDS) {
    test(`a package.json ${field} entry`, () =>
      assert.deepEqual(offendersOf({ [MANIFEST]: manifestWith(field, pay) }), [`${MANIFEST}: ${pay}`]));
  }
});

const SPARED = [
  ["a package that only starts with the name", `import x from "${pay}-like";\n`],
  ["a prose mention", `// we never import ${pay} here, nor call ${pay}.charge()\n`],
  ["another package of the same vendor family", 'import x from "@azure/identity";\n'],
  ["another aws client", 'import x from "@aws-sdk/client-s3";\n'],
  ["a string that is not a specifier", `const a = "${pay}";\n`],
];
describe("the scan spares", () => {
  for (const [title, content] of SPARED) {
    test(title, () => assert.deepEqual(offendersOf({ [SOURCE]: content }), []));
  }
  test("a file outside the source folders", () =>
    assert.deepEqual(offendersOf({ "packages/testkit/test/x.mjs": `import "${pay}";\n` }), []));
});
