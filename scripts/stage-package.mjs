// Stages one publishable package under .artifacts/stage/<package>: the built files of its public entries or programs and
// the files they import, a manifest made for publishing, the Apache-2.0 text and a README. The repository's own
// manifests stay as they are; `pnpm pack` and `npm publish` run on the staged directory.
//
//   node scripts/stage-package.mjs <provider-sdk|core|cli>
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const files = join(root, "scripts/stage-package");
const REPOSITORY = "git+https://github.com/shoutory/shoutory.git";

// The public entries of each package. The SDK's list is the entry table of docs/providers/write-a-provider.md; a change
// to either list is a semver decision.
const PACKAGES = {
  "provider-sdk": {
    description:
      "Write a provider for Shoutory: the adapter interface, manifest schema, egress client and conformance kit",
    entries: [
      "./adapter",
      "./manifest",
      "./result",
      "./egress",
      "./conformance",
      "./conformance/fault-matrix",
    ],
  },
  core: {
    description: "The part of the Shoutory core that @shoutory/provider-sdk uses",
    entries: ["./net", "./counting", "./ledger/client", "./crypto"],
    // Core ships only the folders of its entries: a module an import reaches outside them is a mistake, not a file to ship.
    folders: ["counting", "crypto", "ledger", "net"],
  },
  // The command line has no entry to import: it ships the programs its manifest names and the agent skill.
  cli: {
    description: "Drive a Shoutory server from the terminal or an AI agent",
    assets: ["skills"],
  },
};

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
// Import and export statements at the start of a line, and dynamic imports: a pattern inside a string does not count.
const IMPORT =
  /^\s*(?:(?:import|export)\b[^;"']*?\bfrom|import)\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm;
const importsOf = (text) => [...text.matchAll(IMPORT)].map((match) => match[1] ?? match[2]);
const packageNameOf = (specifier) => specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
const isBuiltin = (specifier) => specifier.startsWith("node:") || builtinModules.includes(specifier);

function workspaceVersion(name) {
  const directory = name.replace("@shoutory/", "");
  return readJson(join(root, "packages", directory, "package.json")).version;
}

// What one built module imports: its script and its declaration file together.
function importsOfModule(packageDir, module) {
  return [".js", ".d.ts"].flatMap((extension) => {
    const file = join(packageDir, module + extension);
    if (!existsSync(file))
      throw new Error(`${module}${extension} is not built: run \`pnpm exec tsc -b\` first`);
    return importsOf(readFileSync(file, "utf8"));
  });
}

// The built modules reachable from the entries by relative imports (paths without extension), and the packages they import.
function closure(packageDir, entries) {
  const modules = new Set();
  const bare = new Set();
  const queue = entries.map((entry) => entry.replace(/\.js$/, ""));
  for (let module = queue.pop(); module !== undefined; module = queue.pop()) {
    if (modules.has(module)) continue;
    modules.add(module);
    for (const specifier of importsOfModule(packageDir, module)) {
      if (specifier.startsWith("."))
        queue.push(posix.join(posix.dirname(module), specifier).replace(/\.js$/, ""));
      else if (!isBuiltin(specifier)) bare.add(specifier);
    }
  }
  return { modules, bare };
}

function dependenciesFor(source, bare, coreEntries) {
  const names = [...new Set([...bare].map(packageNameOf))].sort();
  for (const specifier of bare) {
    const subpath = specifier.startsWith("@shoutory/core/")
      ? `.${specifier.slice("@shoutory/core".length)}`
      : null;
    if (subpath && !coreEntries.includes(subpath))
      throw new Error(`${specifier} is not a published entry of core`);
  }
  return Object.fromEntries(
    names.map((name) => {
      const range = source.dependencies?.[name];
      if (range === undefined)
        throw new Error(`${name} is imported by a public entry but is not a dependency`);
      return [name, range.startsWith("workspace:") ? workspaceVersion(name) : range];
    }),
  );
}

// What a package is entered through: its public entries, or the programs its manifest names.
function surfaceOf(name, source, entries) {
  if (entries === undefined) return { files: Object.values(source.bin), fields: { bin: source.bin } };
  const exportsMap = {};
  for (const entry of entries) {
    const built = source.exports?.[entry]?.default;
    if (!built) throw new Error(`${name} has no export ${entry}`);
    exportsMap[entry] = { types: built.replace(/\.js$/, ".d.ts"), default: built };
  }
  return { files: Object.values(exportsMap).map((entry) => entry.default), fields: { exports: exportsMap } };
}

function checkFolders(name, modules, folders) {
  if (!folders) return;
  for (const module of modules) {
    if (!folders.some((folder) => module.startsWith(`dist/${folder}/`))) {
      throw new Error(`${module} is outside the published folders of ${name}: ${folders.join(", ")}`);
    }
  }
}

function manifestOf(name, source, description, fields, dependencies) {
  return {
    name: source.name,
    version: source.version,
    description,
    license: "Apache-2.0",
    repository: { type: "git", url: REPOSITORY, directory: `packages/${name}` },
    type: "module",
    engines: source.engines ?? { node: ">=26" },
    ...fields,
    dependencies,
    publishConfig: { access: "public" },
  };
}

function copyBuilt(packageDir, out, modules, assets) {
  for (const module of modules) {
    for (const extension of [".js", ".d.ts"]) {
      mkdirSync(dirname(join(out, module)), { recursive: true });
      copyFileSync(join(packageDir, module + extension), join(out, module + extension));
    }
  }
  for (const folder of assets) cpSync(join(packageDir, folder), join(out, folder), { recursive: true });
}

function stage(name) {
  const settings = PACKAGES[name];
  if (!settings) throw new Error(`unknown package "${name}"; use ${Object.keys(PACKAGES).join(" or ")}`);
  const packageDir = join(root, "packages", name);
  const source = readJson(join(packageDir, "package.json"));
  const out = join(root, ".artifacts/stage", name);

  const { files: roots, fields } = surfaceOf(name, source, settings.entries);
  const { modules, bare } = closure(
    packageDir,
    roots.map((file) => file.slice(2)),
  );
  checkFolders(name, modules, settings.folders);
  const dependencies = dependenciesFor(source, bare, PACKAGES.core.entries);

  rmSync(out, { recursive: true, force: true });
  copyBuilt(packageDir, out, modules, settings.assets ?? []);
  const manifest = manifestOf(name, source, settings.description, fields, dependencies);
  writeFileSync(join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  copyFileSync(join(files, "LICENSE-APACHE"), join(out, "LICENSE"));
  copyFileSync(join(files, `README-${name}.md`), join(out, "README.md"));
  console.log(`staged ${source.name}@${source.version}: ${modules.size} modules in ${out}`);
}

stage(process.argv[2]);
