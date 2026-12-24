import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");

// The two ways the server writes an address of a page: a helper given the path, or the origin followed by it.
const BUILDERS = [
  /\b(?:page|pageLink|pageLinkOn\([^)]*\))\(\s*["`](\/[a-z][^"`$#?]*)/g,
  /\$\{[\w.]*(?:[Oo]rigin|base)\}(\/[a-z.][^"`$#?]*)/g,
];
// Served by the server itself, not by the web app.
const SERVED = /^\/(api|mcp|\.well-known)(\/|$)/;

const serverFiles = () =>
  readdirSync(join(root, "apps/api/src"), { recursive: true })
    .map((name) => `apps/api/src/${String(name).replaceAll("\\", "/")}`)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));

const namedPaths = () =>
  serverFiles().flatMap((file) => {
    const source = read(file);
    return BUILDERS.flatMap((pattern) =>
      [...source.matchAll(pattern)].map((match) => [file, match[1]]),
    ).filter(([, path]) => path.length > 1 && !SERVED.test(path));
  });

// A route's path is joined to the paths of the objects it is nested in, which the indentation shows. A layout with no
// path of its own still closes the sibling written before it.
function webRoutes() {
  const open = [];
  const routes = [];
  for (const line of read("apps/web/src/routes.tsx").split("\n")) {
    if (line.trimStart().startsWith("{")) {
      const indent = line.search(/\S/);
      while (open.length > 0 && open.at(-1).indent >= indent) open.pop();
      open.push({ indent, path: "" });
    }
    const path = /\bpath: "([^"]+)"/.exec(line)?.[1];
    if (path === undefined || open.length === 0) continue;
    open.at(-1).path = path;
    routes.push(open.flatMap((one) => one.path.split("/")).filter((segment) => segment !== ""));
  }
  return routes;
}

// A path that ends in "/" goes on with a value, which takes one segment of the route.
function served(path, routes) {
  const segments = path.split("/").slice(1);
  return routes.some(
    (route) =>
      route.length === segments.length &&
      route.every((part, at) => part.startsWith(":") || segments[at] === "" || segments[at] === part),
  );
}

// A link handed to a mail is read where it is written: one of those helpers or forms, or a constant or an argument that
// leads to one. Anything else fails, so a new way of building a link cannot slip past the routes.
const DIRECT =
  /^(?:(?:page|pageLink|pageLinkOn\([\w.]+\))\(\s*["`](\/[a-z][^"`$#?]*)|`\$\{[\w.]*(?:[Oo]rigin|base)\}(\/[a-z][^"`$#?]*))/;

// The parts of a list at its own depth.
function parts(list) {
  const found = [""];
  let depth = 0;
  for (const char of list) {
    if ("([{".includes(char)) depth += 1;
    if (")]}".includes(char)) depth -= 1;
    if (char === "," && depth === 0) found.push("");
    else found[found.length - 1] += char;
  }
  return found.map((part) => part.trim()).filter((part) => part !== "");
}

// What stands between the bracket at `from` and the one that closes it.
function inside(source, from) {
  let depth = 0;
  for (let at = from; at < source.length; at += 1) {
    if ("([{".includes(source[at])) depth += 1;
    if (")]}".includes(source[at])) depth -= 1;
    if (depth === 0) return source.slice(from + 1, at);
  }
  return "";
}

function openingBrace(source, at) {
  let depth = 0;
  for (let from = at; from >= 0; from -= 1) {
    if (source[from] === "}") depth += 1;
    if (source[from] === "{" && depth-- === 0) return from;
  }
  return -1;
}

const lastMatch = (text, pattern) => [...text.matchAll(pattern)].at(-1);

// The path an expression written at `at` names, or nothing when it cannot be followed.
function pathsOf(source, expression, at, seen = new Set()) {
  const direct = DIRECT.exec(expression);
  if (direct) return [direct[1] ?? direct[2]];
  if (!/^[A-Za-z_]\w*$/.test(expression) || seen.has(expression)) return [undefined];
  seen.add(expression);
  const before = source.slice(0, at);
  const constant = lastMatch(before, new RegExp(`\\bconst ${expression} = ([^;]+);`, "g"));
  const taken = lastMatch(
    before,
    new RegExp(`\\bconst (\\w+) = \\(([^=]*\\b${expression}: string[^=]*)\\) =>`, "g"),
  );
  if (taken && !(constant?.index > taken.index)) return argumentPaths(source, taken, expression, seen);
  return constant ? pathsOf(source, constant[1].trim(), constant.index, seen) : [undefined];
}

// A link that is a parameter is followed to what each caller passes.
function argumentPaths(source, [, name, parameters], expression, seen) {
  const position = parts(parameters).findIndex((part) => part.startsWith(`${expression}:`));
  const calls = [...source.matchAll(new RegExp(`\\b${name}\\(`, "g"))];
  if (calls.length === 0) return [undefined];
  return calls.flatMap((call) => {
    const argument = parts(inside(source, call.index + call[0].length - 1))[position] ?? "";
    return pathsOf(source, argument, call.index, new Set(seen));
  });
}

// One mail, from the place where its template is named: [the link as written, the path it leads to].
function mailAt(source, at) {
  const open = openingBrace(source, at);
  const entries = parts(inside(source, open));
  const spread = entries.find((entry) => entry.startsWith("..."));
  if (spread) return [[spread, undefined]];
  const link = entries.find((entry) => /^link\b/.test(entry));
  if (link === undefined) return [];
  const written = link === "link" ? "link" : link.replace(/^link:\s*/, "");
  return pathsOf(source, written, open).map((path) => [written, path]);
}

// The queue itself, which takes a mail from the files below.
const QUEUE = "apps/api/src/mail/enqueue.ts";

// Every mail whose template is written out, whatever hands it on. In a file that queues mail, a template that is not
// written out hides which mail it is.
function mailLinks() {
  const callers = serverFiles().filter((file) => file !== QUEUE);
  return callers.flatMap((file) => {
    const source = read(file).replaceAll(/^\s*\/\/.*$/gm, "");
    const queues = /\b(?:enqueueMail|queue)\(/.test(source);
    return [...source.matchAll(/\btemplate\b(?=\s*[:,}])(:\s*"\w+")?/g)].flatMap((found) => {
      if (found[1]) return mailAt(source, found.index).map(([written, path]) => [file, written, path]);
      return queues ? [[file, "a template that is not written out", undefined]] : [];
    });
  });
}

test("every link handed to a mail is read and names a route of the web app", () => {
  const routes = webRoutes();
  const links = mailLinks();
  assert.ok(links.length >= 12, "the mail links were not found");
  const refused = links.filter(
    ([, , path]) => path === undefined || (!SERVED.test(path) && !served(path, routes)),
  );
  assert.deepEqual(refused, []);
});

test("every page the server's links name is a route of the web app", () => {
  const routes = webRoutes();
  const named = namedPaths();
  assert.ok(named.length >= 8, "the server's links were not found");
  const missing = named.filter(([, path]) => !served(path, routes));
  assert.deepEqual(missing, []);
});
