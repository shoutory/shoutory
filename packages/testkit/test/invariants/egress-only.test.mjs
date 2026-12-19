import { strict as assert } from "node:assert";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// The network rules and their own cases live in the SDK's conformance kit; Node strips the types on load.
import { CLIENT_PACKAGES, codeOf, networkUses } from "../../../provider-sdk/src/conformance/network-scan.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const EGRESS_DIR = "packages/provider-sdk/src/egress/";
const SKIPPED = new Set(["node_modules", "dist", ".git", ".artifacts", ".turbo"]);
const GLOBS = ["{apps/*,packages/*,packages/providers/*}/src/**/*.{ts,tsx,mts,js,cjs,mjs}"];
const EXTENSIONS = ["ts", "tsx", "mts", "js", "cjs", "mjs"];
const EXCEPTIONS = JSON.parse(readFileSync(join(here, "egress-operator-exceptions.json"), "utf8"));

// The banned words are joined here so this file never matches its own scan.
const word = (...parts) => parts.join("");
const FETCH = word("fe", "tch");
const PROXY = word("Pro", "xy");
// A proxy variable, the node switch that reads them, a proxy agent, or a replaced global dispatcher.
const PROXY_SETTING = new RegExp(
  [
    `\\b(?:(?:HTTPS?|ALL|NO)_|NODE_USE_ENV_)${PROXY}\\b`,
    `(?<![\\w-])--use-env-${PROXY}\\b`,
    `\\b(?:Env)?(?:Https?)?${PROXY}Agent\\b`,
    `\\bsetGlobal${word("Dis", "patcher")}\\b`,
  ].join("|"),
  "i",
);
const MODULE = (name) => `["'](?:node:)?${name}["']`;

const PACKAGE_JSONS = ["package.json", "{apps/*,packages/*,packages/providers/*}/package.json"];

function clientDependencies(base) {
  const exclude = (name) => SKIPPED.has(name);
  return PACKAGE_JSONS.flatMap((pattern) => globSync(pattern, { cwd: base, exclude }))
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => {
      const manifest = JSON.parse(readFileSync(join(base, file), "utf8"));
      return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
        .flatMap((key) => Object.keys(manifest[key] ?? {}))
        .some((name) => CLIENT_PACKAGES.includes(name));
    });
}

// The drivers the operator configures: one entry per driver, tested on the code with comments removed. `import type`
// is removed before the tests run. A source file with one is a finding unless a row of the exceptions list names it.
const OPERATOR_RULES = [
  // Outbound traffic follows the one egress policy; a proxy variable or agent would route around it.
  ["a proxy setting", (code) => PROXY_SETTING.test(code)],
  ["the S3 driver", (code) => /(?:from\s*|import\(\s*)["']@aws-sdk\/client-s3["']/.test(code)],
  ["the SMTP driver", (code) => new RegExp(`(?:from\\s*|import\\(\\s*)${MODULE("nodemailer")}`).test(code)],
  // Also as a dynamic import: the telemetry module loads the exporter only when an endpoint is set.
  ["an OTLP exporter", (code) => /(?:from\s*|import\(\s*)["']@opentelemetry\/exporter-[\w-]+["']/.test(code)],
];

function inTestFile(file) {
  return file.split("/").includes("test") || /\.test\.(ts|tsx|mts|js|cjs|mjs)$/.test(file);
}

function scannedFiles(base) {
  const exclude = (name) => SKIPPED.has(name);
  return GLOBS.flatMap((pattern) => globSync(pattern, { cwd: base, exclude }))
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) =>
        !file.startsWith(EGRESS_DIR) &&
        !file.startsWith("packages/testkit/") &&
        !file.startsWith("apps/web/") &&
        !inTestFile(file),
    );
}

function uses(text) {
  const { code } = codeOf(text);
  return [...networkUses(text), ...OPERATOR_RULES.filter(([, found]) => found(code)).map(([name]) => name)];
}

const filesWithUse = (base) =>
  scannedFiles(base).filter((file) => uses(readFileSync(join(base, file), "utf8")).length > 0);
const unlisted = (base, rows) => filesWithUse(base).filter((file) => !rows.some((row) => row.path === file));
function rowProblems(base, rows) {
  const withUse = new Set(filesWithUse(base));
  return rows.flatMap((row) => {
    if (typeof row.id !== "string" || row.id === "") return [`${row.path}: no id`];
    if (typeof row.reason !== "string" || row.reason.trim() === "") return [`${row.path}: no reason`];
    if (!existsSync(join(base, row.path))) return [`${row.path}: the file does not exist`];
    return withUse.has(row.path) ? [] : [`${row.path}: no network use`];
  });
}

function plant(files) {
  const base = mkdtempSync(join(tmpdir(), "egress-only-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), content);
  }
  return base;
}

test("no network call outside the egress directory or an exception row", () => {
  assert.ok(scannedFiles(root).length >= 10, "fewer than 10 files were scanned");
  assert.deepEqual(unlisted(root, EXCEPTIONS), []);
});

test("the exceptions list is closed: every row names a file that exists, holds a network use and has a reason", () => {
  assert.ok(EXCEPTIONS.length > 0, "the list is empty");
  assert.deepEqual(rowProblems(root, EXCEPTIONS), []);
});

test("no workspace package depends on an HTTP client package", () => {
  assert.deepEqual(clientDependencies(root), []);
});

test("a planted HTTP client dependency in a package is found", () => {
  const base = plant({
    "package.json": "{}",
    "packages/x/package.json": JSON.stringify({ dependencies: { axios: "1.0.0" } }),
    "packages/y/package.json": JSON.stringify({ devDependencies: { zod: "4.0.0" } }),
  });
  try {
    assert.deepEqual(clientDependencies(base), ["packages/x/package.json"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// The network rules have their own table beside the scanner; these rows are the operator rules and the wiring.
const FLAGGED = [
  ["a node:http request import", `import { request } from "node:http";\n`],
  ["an S3 client import", `import { S3Client } from "@aws-sdk/client-s3";\n`],
  ["a nodemailer import", `import { createTransport } from "nodemailer";\n`],
  [
    "an OTLP exporter import",
    `import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";\n`,
  ],
  ["an OTLP exporter dynamic import", `const m = await import("@opentelemetry/exporter-trace-otlp-http");\n`],
  ["a proxy variable read", `const url = process.env.${word("HTTPS_PRO", "XY")};\n`],
  ["a lower-case proxy variable read by index", `const url = process.env["${word("no_pro", "xy")}"];\n`],
  ["a proxy agent", `const agent = new ${word("Env", "Http", "ProxyAgent")}();\n`],
  ["the all-protocols proxy variable", `const url = process.env.${word("ALL_PRO", "XY")};\n`],
  ["the node env-proxy switch", `process.env.${word("NODE_USE_ENV_", "PROXY")} = "1";\n`],
  ["the env-proxy command-line flag", `spawn(node, ["${word("--use-env-", "proxy")}", file]);\n`],
  ["a global dispatcher", `setGlobal${word("Dis", "patcher")}(agent);\n`],
  ["an https proxy agent", `const agent = new ${word("Https", "ProxyAgent")}(url);\n`],
];
for (const ext of EXTENSIONS) {
  FLAGGED.push([`a .${ext} file`, `await ${FETCH}(url);\n`, ext]);
}
FLAGGED.forEach(([title, content, ext = "ts"], index) => {
  const file = `apps/api/src/planted-${index}.${ext}`;
  test(`the scan flags a planted network use: ${title}`, () => {
    const base = plant({ [file]: content });
    try {
      assert.deepEqual(unlisted(base, []), [file]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

const SPARED = [
  ["a type-only import of http", "apps/api/src/a.ts", `import type { Server } from "node:http";\n`],
  ["the egress client by name", "apps/api/src/e.ts", `await egressFetch(req, policy);\n`],
  ["the egress directory", `${EGRESS_DIR}client.ts`, `import { request } from "undici";\n`],
  ["a test file", "apps/api/src/x.test.ts", `await ${FETCH}(url);\n`],
  ["a test folder", "packages/db/test/integration/x.ts", `await ${FETCH}(url);\n`],
  ["the testkit", "packages/testkit/src/simulator/x.ts", `await ${FETCH}(url);\n`],
  ["the web app", "apps/web/src/x.ts", `await ${FETCH}(url);\n`],
];
for (const [title, file, content] of SPARED) {
  test(`the scan spares ${title}`, () => {
    const base = plant({ [file]: content });
    try {
      assert.deepEqual(unlisted(base, []), []);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

test("a row listing a file clears that file, and a row naming a file with no network use fails", () => {
  const listed = "apps/api/src/mail/listed.ts";
  const clean = "apps/api/src/mail/clean.ts";
  const base = plant({
    [listed]: `import { createTransport } from "nodemailer";\n`,
    [clean]: "export const x = 1;\n",
  });
  try {
    const row = (path) => ({ id: "x", path, reason: "a reason" });
    assert.deepEqual(unlisted(base, [row(listed)]), []);
    assert.deepEqual(rowProblems(base, [row(listed)]), []);
    assert.deepEqual(rowProblems(base, [row(clean)]), [`${clean}: no network use`]);
    assert.deepEqual(rowProblems(base, [row("apps/api/src/gone.ts")]), [
      "apps/api/src/gone.ts: the file does not exist",
    ]);
    assert.deepEqual(rowProblems(base, [{ id: "x", path: listed, reason: " " }]), [`${listed}: no reason`]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
