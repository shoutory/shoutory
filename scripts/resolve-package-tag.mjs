// Resolves a package tag (`<component>-v<version>`) to the package it publishes and prints `package=`, `version=` and
// `name=` for the workflow output. A package is publishable only when it is named in the table for the asking registry,
// so any other tag stops before an artefact exists.
//
//   node scripts/resolve-package-tag.mjs <tag> [npm|pypi]
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLISHED } from "./published-packages.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Stable versions only: packages are released from main, and a prerelease version has no publish path.
const SEMVER = /^([a-z][a-z0-9-]*)-v(\d+\.\d+\.\d+)$/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function versionIn(directory, file) {
  const text = readFileSync(join(root, directory, file), "utf8");
  return file === "package.json" ? JSON.parse(text).version : /^version\s*=\s*"([^"]+)"/m.exec(text)?.[1];
}

const [, , tag = "", registry = "npm"] = process.argv;
const match = SEMVER.exec(tag);
if (!match) fail("the tag is not a package tag");
const [, component, version] = match;
const row = Object.hasOwn(PUBLISHED, component) ? PUBLISHED[component] : undefined;
if (row?.registry !== registry) fail(`"${component}" is not on the ${registry} publish allowlist`);

const found = versionIn(row.directory, row.version);
if (found !== version) fail(`the tag says ${version} but ${row.directory} is ${found}`);
console.log(`package=${component}`);
console.log(`version=${version}`);
console.log(`name=${row.name}`);
