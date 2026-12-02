import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (path) => readFileSync(join(root, path), "utf8");
const store = join(root, "node_modules/.pnpm");
const installed = (prefix, tail) => {
  const folder = readdirSync(store).find((name) => name.startsWith(prefix));
  assert.ok(folder, `${prefix} is installed`);
  return readFileSync(join(store, folder, "node_modules", tail), "utf8");
};

// The social sign-in relies on behaviour the library does not document: credentials read at call time, the database
// state strategy and the cookie names. A library bump must re-read each before this passes again.
test("the library behind the social sign-in stays on the version whose source was read", () => {
  const manifest = JSON.parse(read("apps/api/package.json"));
  assert.equal(manifest.dependencies["better-auth"], "1.7.16");
  assert.equal(manifest.dependencies["@better-auth/core"], "1.7.16");
});

test("the Google and GitHub providers read their credentials from the options at call time", () => {
  const google = installed("@better-auth+core@1.7.16", "@better-auth/core/dist/social-providers/google.mjs");
  assert.match(google, /createAuthorizationURL\([^)]*\)\s*\{[\s\S]*getPrimaryClientId\(options\.clientId\)/);
  const github = installed("@better-auth+core@1.7.16", "@better-auth/core/dist/social-providers/github.mjs");
  assert.match(github, /options\.getUserInfo/);
});

test("the OAuth state is kept in the database under a signed host-bound cookie and never by the cookie strategy", () => {
  const auth = read("apps/api/src/auth/auth.ts");
  assert.match(auth, /state:\s*\{\s*name:\s*OAUTH_STATE_COOKIE/);
  assert.doesNotMatch(auth, /storeStateStrategy/);
  assert.match(read("apps/api/src/auth/cookie.ts"), /OAUTH_STATE_COOKIE = "__Host-shoutory_oauth_state"/);
  const state = installed("better-auth@1.7.16", "better-auth/dist/state.mjs");
  assert.match(state, /storeStateStrategy === "cookie"/);
  assert.match(state, /deleteVerificationByIdentifier\(getAuthStateVerificationIdentifier\(state\)\)/);
});

test("the cookies a hook sets on a thrown redirect travel on the router's registered symbol", () => {
  const router = installed("better-call@", "better-call/dist/error.mjs");
  assert.match(router, /Symbol\.for\("better-call:api-error-headers"\)/);
  assert.match(
    read("apps/api/src/auth/social-handlers.ts"),
    /Symbol\.for\("better-call:api-error-headers"\)/,
  );
});

test("the library's own social routes stay disabled and only our routes carry the flow", () => {
  const paths = read("apps/api/src/auth/paths.ts");
  for (const path of [
    "/sign-in/social",
    "/callback/:id",
    "/link-social",
    "/unlink-account",
    "/list-accounts",
  ]) {
    assert.ok(paths.includes(`"${path}"`), `${path} stays in the disabled list`);
  }
  for (const route of [
    "/social/providers",
    "/social/start",
    "/social/link",
    "/social/unlink",
    "/social/accounts",
    "/callback/",
  ]) {
    assert.ok(paths.includes(`}${route}`), `${route} is an own route`);
  }
});
