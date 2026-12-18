import { strict as assert } from "node:assert";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SKIPPED = new Set(["node_modules", "dist", ".git", ".artifacts", ".turbo"]);
// Every source file of the API is scanned, so a new directory is covered when it lands, except these directories,
// each of which reads paths for a reason that is not a decision to let a request through.
const EXCLUDED = [
  ["static", "serves files and checks the file path for traversal"],
  ["logging", "redacts secrets out of urls before they are logged"],
  ["telemetry", "rewrites exporter urls and span attributes"],
  ["notify", "parses the urls of outbound webhook targets"],
];
const GLOBS = ["apps/api/src/**/*.ts"];

// The words are joined here so this file never matches its own scan.
const word = (...parts) => parts.join("");
const PATH_READ = String.raw`(?:\bc\.req\.(?:raw\.)?(?:path|url)|\bctx\.path|\bcontext\.path|\breq\.(?:path|url)|\.pathname|\bgetPath\s*\([^()]*\)|\broutePath\b)`;
const ALIAS = new RegExp(
  String.raw`\b(?:const|let)\s+(\w+)\s*=\s*[^;\n]*(?:${PATH_READ}|\bgetPath\s*\()`,
  "g",
);
const DESTRUCTURED = /\b(?:const|let)\s*\{([^}]*)\}\s*=/g;
const MATCHERS = `(?:${["incl", "udes"].join("")}|startsWith|endsWith|match|matchAll|search|indexOf)`;

function destructuredPathnames(code) {
  return [...code.matchAll(DESTRUCTURED)].flatMap((match) => {
    const entry = /\bpathname\b\s*(?::\s*(\w+))?/.exec(match[1]);
    return entry ? [entry[1] ?? "pathname"] : [];
  });
}

// A request path is "read" through the request, or through a name assigned from it in the same file. A skip is wrong
// when that value meets a substring, prefix, suffix or pattern test; an exact comparison or set lookup is the rule.
function pathNames(code) {
  const aliases = [...[...code.matchAll(ALIAS)].map((match) => match[1]), ...destructuredPathnames(code)];
  return [PATH_READ, ...aliases.map((name) => String.raw`\b${name}\b`)];
}

function matchesBySubstring(code) {
  return pathNames(code).some((name) => {
    const receiver = new RegExp(String.raw`${name}\s*(?:\?\.|\.)\s*${MATCHERS}\s*\(`);
    const argument = new RegExp(String.raw`\.(?:test|${MATCHERS})\s*\(\s*${name}`);
    return receiver.test(code) || argument.test(code);
  });
}

function withoutComments(text) {
  return text.replaceAll(/\/\*[\s\S]*?\*\//g, " ").replaceAll(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

function scanned(base) {
  const exclude = (name) => SKIPPED.has(name);
  return GLOBS.flatMap((pattern) => globSync(pattern, { cwd: base, exclude }))
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !/\.test\.ts$/.test(file))
    .filter((file) => !EXCLUDED.some(([dir]) => file.startsWith(`apps/api/src/${dir}/`)));
}

const offenders = (base) =>
  scanned(base).filter((file) => matchesBySubstring(withoutComments(readFileSync(join(base, file), "utf8"))));

function plant(files) {
  const base = mkdtempSync(join(tmpdir(), "auth-skip-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), content);
  }
  return base;
}

test("no auth or permission code skips a request by a path substring, prefix or pattern", () => {
  assert.ok(scanned(root).length >= 20, "fewer than 20 files were scanned");
  assert.deepEqual(offenders(root), []);
});

test("every excluded directory exists and has a reason", () => {
  for (const [dir, reason] of EXCLUDED) {
    assert.ok(existsSync(join(root, "apps/api/src", dir)), `${dir} does not exist`);
    assert.ok(reason.trim() !== "", `${dir} has no reason`);
  }
});

const INCLUDES = word("incl", "udes");
const FLAGGED = [
  ["a substring test on the path", `if (c.req.path.${INCLUDES}("/health")) return next();\n`],
  ["a prefix test on the path", `if (c.req.path.startsWith("/public/")) return next();\n`],
  ["a suffix test on the path", `if (c.req.path.endsWith(".json")) return next();\n`],
  ["a regex test on the path", `if (/^\\/open\\//.test(c.req.path)) return next();\n`],
  ["a regex match on the path", `if (c.req.path.match(/open/)) return next();\n`],
  ["an optional-chained prefix test", `if (c.req.path?.startsWith("/x")) return next();\n`],
  [
    "a path read from the url",
    `const p = new URL(c.req.url).pathname;\nif (p.startsWith("/x")) return next();\n`,
  ],
  ["an alias of the path", `const path = c.req.path;\nif (path.${INCLUDES}("health")) return next();\n`],
  ["a plugin context path", `if (ctx.path.startsWith("/sign-in")) return;\n`],
  ["the raw request url", `if (c.req.raw.url.${INCLUDES}("/open")) return next();\n`],
  ["getPath", `const p = getPath(c.req.raw);\nif (p.startsWith("/open")) return next();\n`],
  ["getPath tested in place", `if (getPath(c.req.raw).startsWith("/open")) return next();\n`],
  ["the route path", `if (c.req.routePath.startsWith("/open")) return next();\n`],
  [
    "a destructured pathname",
    `const { pathname } = new URL(c.req.url);\nif (pathname.startsWith("/open")) return next();\n`,
  ],
  [
    "a destructured pathname under another name",
    `const { search, pathname: where } = new URL(c.req.url);\nif (where.${INCLUDES}("/open")) return next();\n`,
  ],
  [
    "a list of prefixes tried against the path",
    `if (OPEN.some((p) => c.req.path.startsWith(p))) return next();\n`,
  ],
  ["the path passed as the argument", `if (OPEN.some((p) => p.${INCLUDES}(c.req.path))) return next();\n`],
];
FLAGGED.forEach(([title, content], index) => {
  const file = `apps/api/src/auth/planted-${index}.ts`;
  test(`the scan flags a planted skip: ${title}`, () => {
    const base = plant({ [file]: content });
    try {
      assert.deepEqual(offenders(base), [file]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

const SPARED = [
  [
    "an exact comparison",
    "apps/api/src/errors/a.ts",
    `const d = c.req.path === "/readyz" ? undefined : x;\n`,
  ],
  ["a set lookup", "apps/api/src/restore/b.ts", `if (EXEMPT.has(c.req.path)) return next();\n`],
  ["a plugin path compared exactly", "apps/api/src/auth/c.ts", `if (ctx.path !== TOTP_PATH) return;\n`],
  ["a comment that names the test", "apps/api/src/auth/d.ts", `// never c.req.path.startsWith("/x") here\n`],
  ["a string method on another value", "apps/api/src/auth/e.ts", `if (name.startsWith("x")) return;\n`],
  ...EXCLUDED.map(([dir]) => [
    `the excluded ${dir} directory`,
    `apps/api/src/${dir}/f.ts`,
    `if (c.req.path.startsWith("/x")) return;\n`,
  ]),
];
for (const [title, file, content] of SPARED) {
  test(`the scan spares ${title}`, () => {
    const base = plant({ [file]: content });
    try {
      assert.deepEqual(offenders(base), []);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
