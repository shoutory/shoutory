// Resolves a package tag (`<component>-v<version>`) to the package it publishes and prints `package=` and `version=`
// for the workflow output. A package is publishable only when it is named in ALLOWED, so any other tag stops before a
// tarball exists.
//
//   node scripts/resolve-package-tag.mjs <tag>
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Tag component -> package directory under packages/.
const ALLOWED = { core: "core", "provider-sdk": "provider-sdk", cli: "cli" };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Stable versions only: packages are released from main, and a prerelease version has no publish path.
const SEMVER = /^([a-z][a-z0-9-]*)-v(\d+\.\d+\.\d+)$/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const match = SEMVER.exec(process.argv[2] ?? "");
if (!match) fail("the tag is not a package tag");
const [, component, version] = match;
if (!Object.hasOwn(ALLOWED, component)) fail(`"${component}" is not on the publish allowlist`);

const directory = ALLOWED[component];
const manifest = JSON.parse(readFileSync(join(root, "packages", directory, "package.json"), "utf8"));
if (manifest.version !== version)
  fail(`the tag says ${version} but packages/${directory} is ${manifest.version}`);
console.log(`package=${directory}`);
console.log(`version=${version}`);
