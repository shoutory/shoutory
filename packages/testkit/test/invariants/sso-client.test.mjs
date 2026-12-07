import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const SSO_DIR = "apps/api/src/auth/sso/";
const SOURCES = "{apps/*,packages/*,packages/providers/*}/src/**/*.{ts,tsx,mts,js,cjs,mjs}";
const MANIFESTS =
  "{package.json,apps/*/package.json,packages/*/package.json,packages/providers/*/package.json}";
const isTest = (path) => /\.test\.[a-z]+$/.test(path);

// Banned words are joined here so this file never matches its own scan.
const word = (...parts) => parts.join("");
const JOSE = new RegExp(`from\\s*["']${word("jo", "se")}["']|import\\s*\\(\\s*["']${word("jo", "se")}["']`);
const GENERIC = new RegExp(
  `${word("generic", "OAuth")}|better-auth/plugins/${word("generic", "-oauth")}|${word("sa", "mlify")}|@better-auth/${word("s", "so")}`,
);
const REMOTE_SET = word("createRemote", "JWKSet");

const files = () =>
  globSync(SOURCES, { cwd: root })
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => !isTest(path) && !path.includes("/node_modules/"));
const read = (path) => readFileSync(join(root, path), "utf8");

test("the JWT library is imported only under the company sign-in folder", () => {
  const all = files();
  assert.ok(all.length >= 50);
  const found = all.filter((path) => !path.startsWith(SSO_DIR) && JOSE.test(read(path)));
  assert.deepEqual(found, []);
});

test("no manifest names the Better-Auth SSO package or the SAML library, and no source uses the generic OAuth plugin", () => {
  const everyManifest = globSync(MANIFESTS, { cwd: root });
  assert.ok(everyManifest.length >= 3);
  const manifests = everyManifest.filter((path) => GENERIC.test(read(path)));
  const all = files();
  assert.ok(all.length >= 50);
  const sources = all.filter((path) => GENERIC.test(read(path)));
  assert.deepEqual(
    [...manifests, ...sources].map((path) => relative(root, join(root, path))),
    [],
  );
});

test("a remote key set is made only with the custom fetch, in one file", () => {
  const makers = files().filter((path) => read(path).includes(REMOTE_SET));
  assert.ok(makers.length >= 1);
  assert.deepEqual(makers, [`${SSO_DIR}jwks.ts`]);
  assert.match(read(makers[0]), /\[customFetch\]\s*:/);
});
