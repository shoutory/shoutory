import { strict as assert } from "node:assert";
import { globSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

// A client's connect through a link resolves its provider from the one registry the member connect uses, and decides
// whether a provider can be linked from what its manifest and adapter declare, never from its name.
const CONNECT = "apps/api/src/channels/connect.ts";
const LINK_FILES = [CONNECT, "apps/api/src/routes/share/connect.ts", "apps/api/src/routes/share/links.ts"];
const PROVIDERS = "apps/api/src/routes/providers/providers.ts";
const APP = "apps/api/src/app.ts";

const read = (base, file) => readFileSync(join(base, file), "utf8");
const idsOf = (base) =>
  globSync("packages/providers/*/src/manifest.ts", { cwd: base }).map((file) => {
    const found = /^ {2}id: "([a-z_]+)",/m.exec(read(base, file));
    assert.ok(found, `${file} has no manifest id`);
    return found[1];
  });

// The link code and the member connect code name no registered provider id in a string.
function namedProviders(base) {
  const ids = idsOf(base);
  return LINK_FILES.flatMap((file) =>
    ids.filter((id) => new RegExp(`["'\`]${id}["'\`]`).test(read(base, file))).map((id) => `${file}: ${id}`),
  );
}

// The body of an exported or plain function by its name, up to the first line that closes it.
function bodyOf(source, name) {
  const start = source.search(new RegExp(`(function ${name}\\b|const ${name} =)`));
  assert.ok(start >= 0, `no ${name}`);
  const rest = source.slice(start);
  const end = rest.search(/\n(\}|\S)/u);
  return rest.slice(0, end < 0 ? rest.length : end + 2);
}

const decidesByName = (base) =>
  ["linkable"].filter((name) => /\.id\b|\bid\s*===|manifest\.id/.test(bodyOf(read(base, PROVIDERS), name)));

// The map the link creation reads and the one the connect service reads are the one `providers` of the channel wiring.
function sameRegistry(base) {
  const app = read(base, APP);
  const toLinks = /registerShareLinks\(\s*app,\s*[^,]+,\s*(\w+)\s*\)/.exec(app)?.[1];
  const toConnect = /createConnectService\(\{[\s\S]*?\bproviders,/.test(app);
  return toLinks === "providers" && toConnect;
}

function plant(files) {
  const base = mkdtempSync(join(tmpdir(), "connect-link-registry-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), content);
  }
  return base;
}

test("the link code and the member connect code name no registered provider", () => {
  assert.ok(idsOf(root).length >= 4, "the manifests were not found");
  assert.deepEqual(namedProviders(root), []);
});

test("whether a provider can be linked is decided from its manifest and adapter, never from its id", () => {
  assert.deepEqual(decidesByName(root), []);
});

test("link creation and the connect service read the one registry of the channel wiring", () => {
  assert.equal(sameRegistry(root), true);
});

const LINK_STUBS = Object.fromEntries(LINK_FILES.map((file) => [file, "export {};\n"]));
test("a planted provider id, a decision by id and a second registry are each caught", () => {
  const named = plant({
    ...LINK_STUBS,
    "packages/providers/x/src/manifest.ts": '  id: "planted",\n',
    [CONNECT]: 'const a = "planted";\n',
  });
  assert.deepEqual(namedProviders(named), [`${CONNECT}: planted`]);
  const byId = plant({
    [PROVIDERS]: "export const linkable = (provider) =>\n  provider.manifest.id !== 'x';\n",
  });
  assert.deepEqual(decidesByName(byId), ["linkable"]);
  const split = plant({
    [APP]: "registerShareLinks(app, options.auth, other);\ncreateConnectService({\n  providers,\n});\n",
  });
  assert.equal(sameRegistry(split), false);
});
