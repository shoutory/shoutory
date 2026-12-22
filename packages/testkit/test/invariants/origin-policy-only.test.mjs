import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const files = globSync("apps/api/src/**/*.ts", { cwd: root }).filter((file) => !/\.test\.ts$/.test(file));
const sources = files.map((file) => [
  relative(root, resolve(root, file)),
  readFileSync(resolve(root, file), "utf8"),
]);

test("the scan reads the API sources", () => {
  assert.ok(sources.length >= 100, `only ${sources.length} source files were found`);
});

// The words are joined so this file never matches its own scan.
const ORIGIN = ["public", "Origin"].join("");
const LINK_BASE = ["link", "BaseOf"].join("");

// An origin is compared, and a portal link is built, only through the origin policy: a cloud that adds portal
// hostnames changes nothing else.
const COMPARISON = new RegExp(
  String.raw`(?:===|!==)\s*[\w.]*${ORIGIN}\b|\b[\w.]*${ORIGIN}\s*(?:===|!==)(?!\s*(?:undefined|null)\b)`,
);
const comparisonsIn = (code) =>
  code.split("\n").flatMap((line, index) => (COMPARISON.test(line) ? [index + 1] : []));

// A portal path in a link is allowed only behind a name that the same file assigns from the policy's link base.
const PORTAL_LINK = /\$\{([^}]+)\}\/(?:review#|share\/\$\{)/;
function portalLinkBuildsIn(code) {
  return code.split("\n").flatMap((line, index) => {
    const base = PORTAL_LINK.exec(line)?.[1];
    if (base === undefined) return [];
    const fromPolicy = new RegExp(String.raw`\bconst\s+${base}\s*=\s*${LINK_BASE}\(`);
    return fromPolicy.test(code) ? [] : [index + 1];
  });
}

const constantsOf = (all) =>
  new Map(
    all.flatMap((code) => [...code.matchAll(/\bconst\s+(\w+)\s*=\s*"([^"]+)"/g)].map((m) => [m[1], m[2]])),
  );

// A cookie line is written with `Path=/`; its name must start with `__Host-`, written out or through a constant.
function cookieProblems(code, constants) {
  return code.split("\n").flatMap((line) => {
    if (!line.includes("; Path=/")) return [];
    const named = /(?:\$\{(\w+)\}|(__Host-[\w-]+))=/.exec(line);
    const name = named?.[2] ?? constants.get(named?.[1] ?? "");
    const problems = [];
    if (!name?.startsWith("__Host-")) problems.push("the name does not start with __Host-");
    if (!/;\s*Secure/.test(line)) problems.push("no Secure");
    if (/;\s*Domain=/i.test(line)) problems.push("a Domain attribute");
    return problems.map((problem) => `${problem}: ${line.trim()}`);
  });
}

const offences = (find) => sources.flatMap(([file, code]) => find(code).map((where) => `${file}: ${where}`));

test("no request origin is compared with the public origin outside the origin policy", () => {
  assert.deepEqual(offences(comparisonsIn), []);
});

test("every portal link is built on the policy's link base", () => {
  assert.deepEqual(offences(portalLinkBuildsIn), []);
});

test("every cookie string the API writes is a __Host- cookie with Secure, Path=/ and no Domain", () => {
  const constants = constantsOf(sources.map(([, code]) => code));
  const written = sources.flatMap(([, code]) => code.split("\n").filter((line) => line.includes("; Path=/")));
  assert.ok(written.length >= 3, `only ${written.length} cookie lines were found`);
  assert.deepEqual(
    offences((code) => cookieProblems(code, constants)),
    [],
  );
});

test("each guard catches a planted defect", () => {
  const constants = new Map([
    ["PLAIN_COOKIE", "session"],
    ["HOST_COOKIE", "__Host-session"],
  ]);
  assert.equal(comparisonsIn(`if (origin !== ${ORIGIN}) throw 1;`).length, 1);
  assert.equal(comparisonsIn(`if (${ORIGIN} === undefined) throw 1;`).length, 0);
  const slot = (name) => ["$", "{", name, "}"].join("");
  const build = (base, path) => `const url = \`${slot(base)}${path}\`;`;
  assert.equal(portalLinkBuildsIn(build("auth.origin", "/review#token=")).length, 1);
  assert.equal(
    portalLinkBuildsIn(`const base = other();\n${build("base", `/share/${slot("kind")}`)}`).length,
    1,
  );
  const fromPolicy = `const base = ${LINK_BASE}(p, "portal", o);\n${build("base", `/share/${slot("kind")}`)}`;
  assert.equal(portalLinkBuildsIn(fromPolicy).length, 0);
  const line = (name, rest) => `\`\${${name}}=x; Path=/; ${rest}\``;
  assert.equal(cookieProblems(line("PLAIN_COOKIE", "Secure"), constants).length, 1);
  assert.equal(cookieProblems(line("HOST_COOKIE", "HttpOnly"), constants).length, 1);
  assert.equal(cookieProblems(line("HOST_COOKIE", "Secure; Domain=a.test"), constants).length, 1);
  assert.equal(cookieProblems(line("HOST_COOKIE", "Secure"), constants).length, 0);
});
