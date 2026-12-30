import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const biome = join(root, "node_modules/@biomejs/biome/bin/biome");

// The fixture lives in a temporary directory that holds only a copy of the repository's biome.json.
function lint(path, code) {
  const dir = mkdtempSync(join(tmpdir(), "lint-fixture-"));
  try {
    copyFileSync(join(root, "biome.json"), join(dir, "biome.json"));
    // biome.json lists its plugin files, so each one is copied beside it.
    mkdirSync(join(dir, "biome-plugins"));
    for (const plugin of readdirSync(join(root, "biome-plugins"))) {
      copyFileSync(join(root, "biome-plugins", plugin), join(dir, "biome-plugins", plugin));
    }
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), code);
    const run = spawnSync(process.execPath, [biome, "lint", "--vcs-enabled=false", path], {
      cwd: dir,
      encoding: "utf8",
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const src = "apps/api/src/fixture.ts";
const web = "apps/web/src/fixture.tsx";
const PLUGIN_MESSAGE = "Raw HTML write is banned";
const imp = (from) => `import * as m from "${from}";\nexport { m };\n`;
const html = (element) => `export const View = ({ x }) => (\n  ${element}\n);\n`;
const longBody = Array.from({ length: 52 }, (_, i) => `  const v${i} = ${i};`).join("\n");
const nested = Array.from({ length: 12 }, (_, i) => `if (a > ${i}) { if (b > ${i}) { c += 1; } }`).join("\n");

// A rule missing from biome.json makes its row pass the lint and fail the test.
const REFUSED = [
  ["console in src", src, 'console.log("x");\n', "suspicious/noConsole"],
  ["Math.random in src", src, "export const n = Math.random();\n", "noJsRestrictedProperties"],
  ["a function over 50 lines", src, `export function f() {\n${longBody}\n}\n`, "noExcessiveLinesPerFunction"],
  ["an empty catch", src, "try { f(); } catch (e) {}\n", "noEmptyBlockStatements"],
  ["a catch that only rethrows", src, "try { f(); } catch (e) { throw e; }\n", "noUselessCatch"],
  [
    "cognitive complexity over the limit",
    src,
    `export function g(a, b) {\n  let c = 0;\n${nested}\n  return c;\n}\n`,
    "noExcessiveCognitiveComplexity",
  ],
  ["hono jwt", src, imp("hono/jwt"), "noRestrictedImports"],
  ["hono cors", src, imp("hono/cors"), "noRestrictedImports"],
  ["hono serve-static", src, imp("hono/serve-static"), "noRestrictedImports"],
  ["node-server serve-static", src, imp("@hono/node-server/serve-static"), "noRestrictedImports"],
  ["hono aws-lambda", src, imp("hono/aws-lambda"), "noRestrictedImports"],
  ["react-router dev", src, imp("@react-router/dev/vite"), "noRestrictedImports"],
  ["a plugin outside the allowlist", src, imp("better-auth/plugins/organization"), "noRestrictedImports"],
  [
    "dangerouslySetInnerHTML",
    web,
    html("<div dangerouslySetInnerHTML={{ __html: x }} />"),
    "noDangerouslySetInnerHtml",
  ],
  [
    "dangerouslySetInnerHTML with children",
    web,
    html("<div dangerouslySetInnerHTML={{ __html: x }}>y</div>"),
    "noDangerouslySetInnerHtmlWithChildren",
  ],
  // The plugin of biome-plugins matches writes of raw HTML and says so in its own message, so a row cannot pass on
  // another rule's output.
  ...[
    ["an innerHTML write", "el.innerHTML = x;"],
    ["an outerHTML write", "el.outerHTML = x;"],
    ["an innerHTML write in bracket form", 'el["innerHTML"] = x;'],
    ["an innerHTML append", "el.innerHTML += x;"],
    ["document.write", "document.write(x);"],
    ["document.writeln", "document.writeln(x);"],
  ].map(([label, body]) => [label, web, `export const f = (el, x) => { ${body} };\n`, PLUGIN_MESSAGE]),
  ...[
    ["insertAdjacentHTML", 'el.insertAdjacentHTML("beforeend", x);'],
    ["setHTMLUnsafe", "el.setHTMLUnsafe(x);"],
    ["parseHTMLUnsafe", "Document.parseHTMLUnsafe(x);"],
    ["createContextualFragment", "range.createContextualFragment(x);"],
  ].map(([label, body]) => [
    label,
    web,
    `export const f = (el, range, x) => { ${body} };\n`,
    "noJsRestrictedProperties",
  ]),
  ["a route imported by a shared module", src, imp("./routes/posts/posts.js"), "noRestrictedImports"],
  [
    "a route imported by a job",
    "apps/api/src/jobs/import/fixture.ts",
    imp("../../routes/media/media.js"),
    "noRestrictedImports",
  ],
  // One file holds the AI libraries, so every call passes its fetch, its key and its error mapping.
  ...[
    ["ai", "apps/api/src/fixture.ts"],
    ["@ai-sdk/openai", "apps/api/src/fixture.ts"],
    ["@ai-sdk/anthropic", "packages/ai/src/fixture.ts"],
    ["@ai-sdk/openai-compatible", "packages/ai/testing/fixture.ts"],
    ["ai/test", "apps/api/src/routes/a/fixture.ts"],
  ].map(([from, path]) => [`${from} imported outside the adapter`, path, imp(from), "noRestrictedImports"]),
  ["the better-auth browser client", web, imp("better-auth/client"), "noRestrictedImports"],
  ["the better-auth react client", web, imp("better-auth/react"), "noRestrictedImports"],
  ["a better-auth client subpath", web, imp("better-auth/client/plugins"), "noRestrictedImports"],
  ["the better-auth vue client", web, imp("better-auth/vue"), "noRestrictedImports"],
  // The premium calendar parts are commercial; the free views are the subpaths of `@fullcalendar/react`.
  ...[
    "@fullcalendar/premium-common",
    "@fullcalendar/scheduler",
    "@fullcalendar/react-scheduler",
    "@fullcalendar/resource-timeline",
    "@fullcalendar/resource-timeline/index.js",
    "@full-ui/scheduler",
  ].map((from) => [`the premium calendar import ${from}`, web, imp(from), "noRestrictedImports"]),
];

for (const [label, path, code, rule] of REFUSED) {
  test(`lint refuses ${label}`, () => {
    const { status, output } = lint(path, code);
    assert.notEqual(status, 0, output);
    assert.ok(output.includes(rule), output);
  });
}

// An override replaces a rule's options, so the one for the modules outside the routes has to repeat every ban.
test("lint keeps every base import ban for the modules that may not import a route", () => {
  const config = JSON.parse(readFileSync(join(root, "biome.json"), "utf8"));
  const base = config.linter.rules.style.noRestrictedImports.options;
  const outside = config.overrides.find((o) => o.linter?.rules?.style?.noRestrictedImports);
  const { paths, patterns } = outside.linter.rules.style.noRestrictedImports.options;
  assert.deepEqual(paths, base.paths);
  assert.deepEqual(patterns.slice(0, -1), base.patterns);
});

const ALLOWED = [
  ["a route imported by the app", "apps/api/src/app.ts", imp("./routes/posts/posts.js")],
  ["a route imported by the entry point", "apps/api/src/main.ts", imp("./routes/posts/posts.js")],
  ["one route module imported by another", "apps/api/src/routes/a/fixture.ts", imp("../../routes/b.js")],
  ["console in scripts", "scripts/fixture.mjs", 'console.log("x");\n'],
  ["Math.random outside src", "packages/testkit/test/fixture.mjs", "export const n = Math.random();\n"],
  ["the AI libraries in their adapter", "packages/ai/src/vercel-adapter.ts", imp("ai")],
  ["our own AI contract by its subpath", src, imp("@shoutory/core/ai")],
  ["our own module in an ai folder", src, imp("./ai/options.js")],
  ["the allowed better-auth two-factor plugin", src, imp("better-auth/plugins/two-factor")],
  ["the free calendar views of @fullcalendar/react", web, imp("@fullcalendar/react/daygrid")],
  ["the allowed better-auth magic-link plugin", src, imp("better-auth/plugins/magic-link")],
  ["a text write in the web app", web, "export const f = (el, x) => { el.textContent = x; };\n"],
  [
    "a catch that handles the error",
    src,
    'import { f, handle } from "./m.js";\ntry { f(); } catch (e) { handle(e); }\n',
  ],
];

for (const [label, path, code] of ALLOWED) {
  test(`lint accepts ${label}`, () => {
    const { status, output } = lint(path, code);
    assert.equal(status, 0, output);
  });
}
